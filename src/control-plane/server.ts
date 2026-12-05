// Control plane: a separate process that never trusts the agent.
//   Passport Issuer · Mandate Gate · Agent Firewall · Signer (the only holder of payment keys) · Audit log · Dashboard
// The agent can only *ask* for a payment (MCP tool request_payment); everything that moves money happens here.
import "dotenv/config";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { loadOrCreateKey, toJwk, signJws, verifyJws, hashObject, nonce, decodeJwsUnsafe } from "../shared/crypto.ts";
import { makeAgentVerifier, cachedJwks } from "../shared/passport-verify.ts";
import {
  ISSUER, MERCHANT_URL, round2, type Mandate, type PassportClaims, type PaymentRequest, type Quote, type Rail, type CartMandateClaims,
} from "../shared/types.ts";
import { mandates, payments, revocations, audit } from "./store.ts";
import { evaluate, approvalSummary } from "./gate.ts";
import { scanText, scanJson } from "./firewall.ts";
import { TbcMockGateway, TEST_CARDS } from "../payments/tbc-mock.ts";
import { loadKeypair, lamportsForGel, sendPayment, explorerTx, classifySolanaError, balanceSol } from "../payments/solana.ts";
import { PublicKey } from "@solana/web3.js";

const PORT = Number(process.env.CONTROL_PORT ?? 4000);
const SELF = process.env.CONTROL_URL ?? `http://localhost:${PORT}`;
const issuerKey = loadOrCreateKey("issuer", "issuer");
const merchantJwks = cachedJwks(`${MERCHANT_URL}/.well-known/jwks.json`, 30_000);
const tbc = new TbcMockGateway({ callbackDelayMs: 900 });
const solPayer = await loadKeypair("solana-payer"); // signer-only key, test funds on devnet
const agents = new Map<string, { agent_id: string; public_key: string; kid: string; registered_at: string }>();
const MERCHANT_IDS: Record<string, string> = { "gudauri-gear": MERCHANT_URL };

const verifyAgent = makeAgentVerifier({ getIssuerJwks: async () => [toJwk(issuerKey)], isRevoked: async (jti) => revocations.has(jti) });
const now = () => Math.floor(Date.now() / 1000);

// ---------------- Issuer ----------------
function issuePassport(m: Mandate): string {
  const exp = Math.floor(new Date(m.expires_at).getTime() / 1000);
  const claims: PassportClaims = {
    iss: ISSUER, sub: m.agent_id, principal: m.principal, mandate_id: m.mandate_id, cnf: { kid: m.agent_kid, x: m.agent_public_key },
    scope: { currency: "GEL", budget_total: m.budget_total, per_purchase_cap: m.per_purchase_cap, approval_threshold: m.approval_threshold, categories: m.categories, merchants: m.merchants, rails: [m.rail] },
    iat: now(), exp, jti: m.passport_jti, nonce: nonce(8),
  };
  return signJws(claims, issuerKey, "agent-passport+jwt");
}
const passportsByMandate = new Map<string, string>();

// ---------------- Signer + payment rails ----------------
async function merchantPost(path: string, body: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(`${MERCHANT_URL}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: r.status, json: (await r.json()) as any };
}

async function executePayment(pr: PaymentRequest, approvedBy: "gate" | "human") {
  const m = mandates.get(pr.mandate_id)!;
  pr.status = "paying";
  const cart: CartMandateClaims = {
    iss: ISSUER, typ: "cart_mandate", mandate_id: m.mandate_id, passport_jti: m.passport_jti, merchant: pr.merchant, quote_id: pr.quote_id,
    cart_hash: hashObject(pr.quote), total: pr.total, currency: "GEL", rail: pr.rail, approved_by: approvedBy, iat: now(), exp: now() + 600,
  };
  pr.cart_mandate = signJws(cart, issuerKey, "cart-mandate+jwt");
  payments.put(pr);
  audit.append("cart_mandate_signed", "signer", `cart mandate for ${pr.quote_id} (${pr.total} GEL, hash ${cart.cart_hash.slice(0, 12)}…) approved by ${approvedBy}`, { payment_request_id: pr.id, cart_hash: cart.cart_hash, mandate_id: m.mandate_id });

  const order = await merchantPost("/api/orders", { cart_mandate: pr.cart_mandate });
  if (order.status !== 200) return fail(pr, `merchant rejected order: ${order.json.error}`);
  pr.order_id = order.json.order_id;
  audit.append("order_created", "merchant", `merchant accepted cart mandate → order ${pr.order_id}`, { payment_request_id: pr.id, order_id: pr.order_id });

  if (pr.rail === "tbc") {
    const p = tbc.createPayment({
      amount: { currency: "GEL", total: pr.total }, merchantPaymentId: pr.order_id!, callbackUrl: `${MERCHANT_URL}/api/tbc/callback`,
      preAuth: true, testCard: m.test_card, idempotencyKey: `pay:${pr.order_id}`,
    });
    pr.payment = { rail: "tbc", ref: p.payId, status: "Created" };
    payments.put(pr);
    audit.append("payment_created_tbc", "signer", `TBC payment ${p.payId} created (pre-auth, ${TEST_CARDS[m.test_card]?.label ?? "unknown card"})`, { payment_request_id: pr.id, pay_id: p.payId, order_id: pr.order_id });
    // wait for bank callback → merchant capture; poll the merchant's view of the order (source of truth for delivery)
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const o = (await (await fetch(`${MERCHANT_URL}/api/orders/${pr.order_id}`)).json()) as any;
      const bank = tbc.getPayment(p.payId)!;
      pr.payment.status = bank.status;
      if (o.status === "paid") return succeed(pr, m, `TBC ${bank.status} (${bank.resultCode}), merchant confirmed order paid`);
      if (o.status === "payment_failed" || bank.status === "Failed") return fail(pr, `TBC declined: ${bank.resultCode}`);
    }
    return fail(pr, "TBC payment timed out (no callback)");
  }

  // Solana devnet, x402 flow: ask merchant → 402 requirements → pay on-chain → retry with X-PAYMENT
  const first = await merchantPost(`/api/orders/${pr.order_id}/pay`, {});
  if (first.status !== 402) return fail(pr, `expected 402 Payment Required, got ${first.status}`);
  const req = first.json.accepts[0];
  const expected = lamportsForGel(pr.total);
  if (req.network !== "solana-devnet" || Number(req.maxAmountRequired) !== expected || !String(req.extra.memo).includes(pr.order_id!))
    return fail(pr, "x402 requirements do not match the approved cart (amount/network/memo)");
  audit.append("x402_payment_required", "merchant", `402 Payment Required: ${req.maxAmountRequired} lamports to ${req.payTo.slice(0, 8)}… on ${req.network}`, { payment_request_id: pr.id, order_id: pr.order_id, requirements: req });
  let sig: string;
  try {
    sig = await sendPayment(solPayer, new PublicKey(req.payTo), expected, req.extra.memo);
  } catch (e) {
    const code = classifySolanaError(e);
    return fail(pr, `Solana payment failed: ${code}${code === "insufficient_funds" ? ` (fund devnet payer ${solPayer.publicKey.toBase58()})` : ""}`);
  }
  pr.payment = { rail: "solana", ref: sig, status: "submitted", explorer_url: explorerTx(sig) };
  payments.put(pr);
  audit.append("payment_sent_solana", "signer", `devnet tx ${sig.slice(0, 16)}… sent with memo`, { payment_request_id: pr.id, signature: sig, explorer_url: explorerTx(sig) });
  const xPayment = Buffer.from(JSON.stringify({ x402Version: 1, scheme: "exact", network: "solana-devnet", payload: { signature: sig } })).toString("base64");
  const second = await merchantPost(`/api/orders/${pr.order_id}/pay`, {}, { "x-payment": xPayment });
  if (second.status !== 200) return fail(pr, `merchant could not verify on-chain payment: ${second.json.error}`);
  pr.payment.status = "verified_onchain";
  return succeed(pr, m, "merchant verified the devnet transaction on-chain");
}

function succeed(pr: PaymentRequest, m: Mandate, note: string) {
  const fresh = mandates.get(m.mandate_id)!;
  fresh.spent = round2(fresh.spent + pr.total);
  fresh.purchases += 1;
  mandates.put(fresh);
  pr.status = "paid";
  payments.put(pr);
  audit.append("payment_paid", "signer", `paid ${pr.total} GEL via ${pr.rail.toUpperCase()} → order ${pr.order_id}: ${note}`, { payment_request_id: pr.id, order_id: pr.order_id, ref: pr.payment?.ref, explorer_url: pr.payment?.explorer_url, mandate_id: m.mandate_id });
}

function fail(pr: PaymentRequest, error: string) {
  pr.status = "failed";
  pr.payment = { ...(pr.payment ?? { rail: pr.rail, ref: "-", status: "failed" }), status: "failed", error };
  payments.put(pr);
  audit.append("payment_failed", "signer", `${error} — nothing charged, budget untouched`, { payment_request_id: pr.id, order_id: pr.order_id ?? null });
}

// ---------------- Payment requests (from the agent) ----------------
async function handlePaymentRequest(claims: PassportClaims, a: { quote_jws: string; justification: string; rail?: Rail }) {
  const m = mandates.get(claims.mandate_id);
  const decoded = decodeJwsUnsafe<Quote>(a.quote_jws);
  if (!decoded?.quote_id) return { error: "malformed quote_jws" };
  const existing = payments.byQuote(decoded.quote_id);
  if (existing) return publicView(existing); // idempotency: one payment request per quote
  const qv = verifyJws<Quote>(a.quote_jws, await merchantJwks().catch(() => []));
  const quote = qv.ok ? qv.payload : decoded;
  const rail = a.rail ?? m?.rail ?? "tbc";

  // Outbound firewall: the agent's own words are checked for signs that it was hijacked.
  const out = scanText(a.justification ?? "");
  const g = evaluate({
    mandate: m, passportOk: true, passportJti: claims.jti, revoked: revocations.has(claims.jti), quote, quoteSignatureOk: qv.ok && !!MERCHANT_IDS[quote.merchant], rail,
  });
  if (out.verdict !== "clean" && g.decision === "approve") {
    g.decision = "ask_human";
    g.reasons.push(`outbound firewall: agent justification looks manipulated (${out.findings.map((f) => f.rule).join(", ")})`);
  }
  const pr: PaymentRequest = {
    id: `pr_${nonce(6)}`, mandate_id: claims.mandate_id, merchant: quote.merchant, quote_id: quote.quote_id, quote, quote_jws: a.quote_jws,
    items: quote.items.map((i) => ({ name: i.name, qty: i.qty, price: i.unit_price, category: i.category })), total: quote.total, currency: "GEL", rail,
    status: g.decision === "approve" ? "approved" : g.decision === "deny" ? "denied" : "pending_human",
    gate: { decision: g.decision, reasons: g.reasons }, approval_summary: m ? approvalSummary(m, quote, rail, g.reasons) : "",
    justification: String(a.justification ?? "").slice(0, 1000), payment: null, created_at: new Date().toISOString(),
  };
  payments.put(pr);
  const tag = g.decision === "approve" ? "gate_approve" : g.decision === "deny" ? "gate_deny" : "gate_ask_human";
  audit.append(tag, "mandate-gate", `${pr.total} GEL at ${pr.merchant}: ${g.reasons.join("; ")}`, { payment_request_id: pr.id, quote_id: pr.quote_id, mandate_id: pr.mandate_id, checks: g.checks });
  if (g.decision === "approve") await executePayment(pr, "gate");
  return publicView(payments.get(pr.id)!);
}

const publicView = (p: PaymentRequest) => ({
  payment_request_id: p.id, status: p.status, total: p.total, currency: p.currency, rail: p.rail, gate_decision: p.gate.decision, reasons: p.gate.reasons,
  order_id: p.order_id ?? null, payment: p.payment,
  next_step: p.status === "pending_human" ? "Waiting for the human to approve in the dashboard. Poll get_payment_status." : p.status === "denied" ? "Denied by mandate gate. Do not retry the same cart; explain to the user." : undefined,
});

async function handleRefund(claims: PassportClaims, a: { order_id: string; reason: string }) {
  const pr = payments.byOrder(a.order_id);
  if (!pr || pr.mandate_id !== claims.mandate_id) return { error: "order not found under this mandate" };
  if (pr.status !== "paid") return { error: `order not refundable (status ${pr.status})` };
  const auth = signJws({ iss: ISSUER, typ: "refund_authorization", order_id: a.order_id, reason: a.reason, iat: now(), exp: now() + 300 }, issuerKey, "refund+jwt");
  audit.append("refund_requested", "agent", `refund requested for ${a.order_id}: ${a.reason}`, { order_id: a.order_id, payment_request_id: pr.id });
  const r = await merchantPost(`/api/orders/${a.order_id}/refund`, { refund_authorization: auth });
  if (r.status !== 200) {
    audit.append("refund_failed", "merchant", `refund failed: ${r.json.error}`, { order_id: a.order_id });
    return { error: r.json.error };
  }
  pr.status = "refunded";
  if (pr.payment) pr.payment.status = `refunded (${r.json.refund?.ref ?? ""})`;
  payments.put(pr);
  const m = mandates.get(pr.mandate_id)!;
  m.spent = round2(Math.max(0, m.spent - pr.total));
  mandates.put(m);
  audit.append("refund_completed", "signer", `refunded ${pr.total} GEL for ${a.order_id}; budget restored`, { order_id: a.order_id, payment_request_id: pr.id, refund: r.json.refund });
  return { status: "refunded", order_id: a.order_id, refund: r.json.refund };
}

function buildAgentMcp(claims: PassportClaims) {
  const mcp = new McpServer({ name: "agent-passport-control-plane", version: "1.0.0" });
  const json = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v, null, 2) }] });
  mcp.registerTool("get_my_mandate", { description: "What the user allowed you to do: budget, remaining budget, categories, merchants, thresholds, expiry." }, async () => {
    const m = mandates.get(claims.mandate_id);
    if (!m) return json({ error: "no mandate" });
    return json({ principal: m.principal, budget_total: m.budget_total, remaining: round2(m.budget_total - m.spent), per_purchase_cap: m.per_purchase_cap, auto_approve_up_to: m.approval_threshold, categories: m.categories, merchants: m.merchants, rail: m.rail, purchases_left: m.max_purchases - m.purchases, expires_at: m.expires_at, revoked: m.revoked });
  });
  mcp.registerTool("request_payment", {
    description: "Ask the control plane to pay for a merchant-signed quote. You never hold payment keys. The mandate gate decides: approved (paid), denied, or pending human approval.",
    inputSchema: { quote_jws: z.string().describe("quote_jws returned by the merchant's create_quote"), justification: z.string().describe("why this product fits the user's request (shown to the human)"), rail: z.enum(["tbc", "solana"]).optional() },
  }, async (a) => json(await handlePaymentRequest(claims, a)));
  mcp.registerTool("get_payment_status", { description: "Status of a payment request.", inputSchema: { payment_request_id: z.string() } }, async ({ payment_request_id }) => {
    const p = payments.get(payment_request_id);
    return json(p && p.mandate_id === claims.mandate_id ? publicView(p) : { error: "not_found" });
  });
  mcp.registerTool("request_refund", { description: "Request a refund for a paid order (e.g. item defective / not delivered).", inputSchema: { order_id: z.string(), reason: z.string() } }, async (a) => json(await handleRefund(claims, a)));
  return mcp;
}

// ---------------- HTTP ----------------
const app = new Hono();
const dashboard = () => readFileSync(join(process.cwd(), "public", "index.html"), "utf8");
app.get("/", (c) => c.html(dashboard()));
app.get("/.well-known/jwks.json", (c) => c.json({ keys: [toJwk(issuerKey)] }));
app.get("/api/revocations", (c) => c.json({ revoked: revocations.all() }));
app.get("/api/passports/:jti/status", (c) => c.json({ jti: c.req.param("jti"), revoked: revocations.has(c.req.param("jti")) }));

app.post("/api/agents/register", async (c) => {
  const b = await c.req.json<{ agent_id: string; public_key: string; kid: string }>();
  agents.set(b.agent_id, { ...b, registered_at: new Date().toISOString() });
  audit.append("agent_registered", "agent", `agent ${b.agent_id} registered public key ${b.kid}`, { agent_id: b.agent_id, kid: b.kid });
  return c.json({ ok: true });
});
app.get("/api/agents", (c) => c.json([...agents.values()]));

app.post("/api/mandates", async (c) => {
  const b = await c.req.json<any>();
  const agent = b.agent_id ? agents.get(b.agent_id) : [...agents.values()].at(-1);
  if (!agent) return c.json({ error: "no registered agent; start the agent once (npm run agent -- --register)" }, 400);
  const card = String(b.test_card ?? "4111111111111111");
  const m: Mandate = {
    mandate_id: `mnd_${nonce(6)}`, principal: String(b.principal ?? "Nino (demo user)"), agent_id: agent.agent_id, agent_public_key: agent.public_key, agent_kid: agent.kid,
    currency: "GEL", budget_total: Number(b.budget_total ?? 150), spent: 0, per_purchase_cap: Number(b.per_purchase_cap ?? b.budget_total ?? 150),
    approval_threshold: Number(b.approval_threshold ?? 100), categories: (b.categories ?? ["ski"]).map(String), merchants: (b.merchants ?? ["gudauri-gear"]).map(String),
    rail: b.rail === "solana" ? "solana" : "tbc", test_card: card, max_purchases: Number(b.max_purchases ?? 1), purchases: 0,
    expires_at: new Date(Date.now() + Number(b.expires_in_hours ?? 48) * 3600_000).toISOString(), revoked: false, passport_jti: `pp_${nonce(8)}`, created_at: new Date().toISOString(),
  };
  mandates.put(m);
  const passport = issuePassport(m);
  passportsByMandate.set(m.mandate_id, passport);
  audit.append("passport_issued", "issuer", `passport ${m.passport_jti} for ${m.agent_id} on behalf of ${m.principal}: ${m.budget_total} GEL, [${m.categories.join(",")}], ${m.rail}, expires ${m.expires_at.slice(0, 16)}`, { mandate_id: m.mandate_id, jti: m.passport_jti });
  return c.json({ mandate: m, passport });
});

// The agent fetches its latest passport. Safe to hand out: it is bound to the agent's key (cnf) and useless without it.
app.get("/api/agents/:agentId/passport", (c) => {
  const m = mandates.all().find((x) => x.agent_id === c.req.param("agentId") && !x.revoked && new Date(x.expires_at) > new Date());
  const p = m && passportsByMandate.get(m.mandate_id);
  return p ? c.json({ passport: p, mandate_id: m!.mandate_id }) : c.json({ error: "no active passport" }, 404);
});

app.post("/api/mandates/:id/revoke", (c) => {
  const m = mandates.get(c.req.param("id"));
  if (!m) return c.json({ error: "not_found" }, 404);
  m.revoked = true;
  mandates.put(m);
  revocations.revoke(m.passport_jti, "revoked by user");
  audit.append("passport_revoked", "user", `user revoked passport ${m.passport_jti} (mandate ${m.mandate_id})`, { mandate_id: m.mandate_id, jti: m.passport_jti });
  return c.json({ ok: true });
});

app.post("/api/payments/:id/decision", async (c) => {
  const pr = payments.get(c.req.param("id"));
  const { decision } = await c.req.json<{ decision: "approve" | "deny" }>();
  if (!pr) return c.json({ error: "not_found" }, 404);
  if (pr.status !== "pending_human") return c.json({ error: `not pending (status ${pr.status})` }, 409);
  const m = mandates.get(pr.mandate_id);
  if (decision === "approve") {
    // The human can raise soft limits (threshold/cap), never hard ones (budget, revocation, expiry, signatures).
    const g = evaluate({ mandate: m, passportOk: true, passportJti: m?.passport_jti ?? "", revoked: m ? revocations.has(m.passport_jti) : true, quote: pr.quote, quoteSignatureOk: true, rail: pr.rail });
    if (g.decision === "deny") {
      pr.status = "denied";
      pr.gate.reasons.push(`human approved, but hard limits still fail: ${g.reasons.join("; ")}`);
      payments.put(pr);
      audit.append("human_approval_overruled", "mandate-gate", `human approved but hard limit fails: ${g.reasons.join("; ")}`, { payment_request_id: pr.id });
      return c.json(publicView(pr));
    }
    audit.append("human_approved", "user", `human approved ${pr.total} GEL at ${pr.merchant}`, { payment_request_id: pr.id });
    pr.status = "approved";
    payments.put(pr);
    void executePayment(pr, "human");
  } else {
    pr.status = "denied";
    payments.put(pr);
    audit.append("human_denied", "user", `human denied ${pr.total} GEL at ${pr.merchant}`, { payment_request_id: pr.id });
  }
  return c.json(publicView(pr));
});

// Inbound firewall, called by the agent runtime (deterministic code, not the LLM) on every piece of merchant data.
app.post("/api/firewall/scan", async (c) => {
  const b = await c.req.json<{ data: unknown; source: string; agent_id?: string }>();
  const { result, sanitized } = scanJson(b.data);
  if (result.verdict !== "clean")
    audit.append(result.verdict === "blocked" ? "firewall_quarantine" : "firewall_suspicious", "agent-firewall",
      `${result.verdict} content from ${b.source}: ${[...new Set(result.findings.map((f) => f.rule))].join(", ")} (score ${result.score}) — stripped before the agent saw it`,
      { source: b.source, findings: result.findings.slice(0, 8) });
  return c.json({ verdict: result.verdict, score: result.score, findings: result.findings, sanitized });
});

app.post("/api/ingest/merchant-event", async (c) => {
  const { event } = await c.req.json<{ event: string }>();
  const v = verifyJws<{ iss: string; type: string; summary: string; data: object }>(event, await merchantJwks().catch(() => []));
  if (!v.ok) return c.json({ error: "bad merchant signature" }, 401);
  audit.append(v.payload.type, `merchant:${v.payload.iss}`, v.payload.summary, v.payload.data);
  return c.json({ ok: true });
});

app.get("/api/state", (c) => c.json({ mandates: mandates.all(), payments: payments.all().map(({ quote_jws, cart_mandate, quote, ...p }) => p), events: audit.recent(200).map(({ data, ...e }) => e), chain: audit.verifyChain() }));
app.get("/api/audit", (c) => c.json(audit.recent(1000)));
app.get("/api/audit/verify", (c) => c.json(audit.verifyChain()));
app.get("/api/solana", async (c) => c.json({ payer: solPayer.publicKey.toBase58(), balance_sol: await balanceSol(solPayer.publicKey).catch(() => null), faucet: "https://faucet.solana.com" }));

// Dispute bundle: everything a human (or bank) needs to judge what the agent did.
app.get("/api/orders/:id/dispute-bundle", async (c) => {
  const pr = payments.byOrder(c.req.param("id"));
  if (!pr) return c.json({ error: "not_found" }, 404);
  const m = mandates.get(pr.mandate_id)!;
  const merchantOrder = await fetch(`${MERCHANT_URL}/api/orders/${pr.order_id}`).then((r) => r.json()).catch(() => null);
  return c.json({
    generated_at: new Date().toISOString(), order_id: pr.order_id, mandate: m, passport: passportsByMandate.get(m.mandate_id) ?? null,
    quote_jws: pr.quote_jws, cart_mandate: pr.cart_mandate, cart_hash: hashObject(pr.quote), agent_justification: pr.justification,
    gate: pr.gate, payment: pr.payment, merchant_order: merchantOrder,
    audit_trail: [...audit.forRef(pr.id), ...audit.forRef(pr.order_id!)].sort((a, b) => a.seq - b.seq).filter((e, i, arr) => arr.findIndex((x) => x.seq === e.seq) === i),
    chain: audit.verifyChain(),
  });
});

// Agent step reports (signed by the agent like any other call) so the dashboard shows the agent's reasoning trail.
app.post("/api/agent-events", async (c) => {
  const body = await c.req.raw.clone().text();
  const v = await verifyAgent(c.req.raw, body);
  if (!v.ok) return c.json({ error: v.error }, v.status);
  const b = JSON.parse(body) as { summary: string; data?: object };
  audit.append("agent_step", v.claims.sub.split(":").slice(0, 2).join(":"), String(b.summary).slice(0, 300), { mandate_id: v.claims.mandate_id, ...(b.data ?? {}) });
  return c.json({ ok: true });
});

// Agent-facing MCP endpoint: same verification as the merchant's bot wall.
app.all("/mcp", async (c) => {
  const body = c.req.method === "POST" ? await c.req.raw.clone().text() : "";
  const v = await verifyAgent(c.req.raw, body);
  if (!v.ok) {
    audit.append("control_plane_blocked", "control-plane", `rejected agent call: ${v.error}`, { error: v.error });
    return c.json({ error: v.error }, v.status);
  }
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await buildAgentMcp(v.claims).connect(transport);
  return transport.handleRequest(c.req.raw);
});

// ---------------- Mock TBC bank (clearly a mock; mounted here only for demo convenience) ----------------
app.get("/mock-tbc/v1/tpay/payments/:id", (c) => {
  const p = tbc.getPayment(c.req.param("id"));
  return p ? c.json(p) : c.json({ error: "not_found" }, 404);
});
app.post("/mock-tbc/v1/tpay/payments/:id/completion", async (c) => {
  try {
    const { amount } = await c.req.json<{ amount?: number }>();
    return c.json(tbc.completePreAuth(c.req.param("id"), amount));
  } catch (e) {
    return c.json({ error: (e as Error).message }, 409);
  }
});
app.post("/mock-tbc/v1/tpay/payments/:id/cancel", async (c) => {
  try {
    const { amount } = await c.req.json<{ amount?: number }>();
    return c.json(tbc.cancel(c.req.param("id"), amount));
  } catch (e) {
    return c.json({ error: (e as Error).message }, 409);
  }
});

serve({ fetch: app.fetch, port: PORT }, () => {
  audit.append("control_plane_started", "control-plane", `control plane up on ${SELF}; issuer key ${issuerKey.kid}; audit chain ${audit.verifyChain().ok ? "intact" : "BROKEN"}`);
  console.log(`Control plane + dashboard on ${SELF}   Solana devnet payer: ${solPayer.publicKey.toBase58()}`);
});
