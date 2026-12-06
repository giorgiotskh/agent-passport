// Control plane: a separate process that never trusts the agent.
//   Passport Issuer · Mandate Gate (+ choice check) · Agent Firewall · Signer (the only holder of payment keys) ·
//   hash-chained Audit log · Dashboard API
// The agent can only *ask* for a payment (MCP tool request_payment); everything that moves money happens here.
import "dotenv/config";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { existsSync, readFileSync } from "node:fs";
import { join, normalize, extname } from "node:path";
import { spawn } from "node:child_process";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { PublicKey } from "@solana/web3.js";
import { loadOrCreateKey, toJwk, signJws, verifyJws, hashObject, nonce, decodeJwsUnsafe } from "../shared/crypto.ts";
import { agentPassportGuard, cachedJwks } from "../shared/passport-verify.ts";
import { ISSUER, MERCHANT_URL, MERCHANT_ID, round2, type Mandate, type PassportClaims, type PaymentRequest, type Quote, type Rail, type CartMandateClaims, type Intent } from "../shared/types.ts";
import { mandates, payments, revocations, audit, flagged } from "./store.ts";
import { startTelegramApprovals } from "./telegram.ts";
import { mandateInput } from "./input.ts";
import { evaluate, approvalSummary, approvalCard } from "./gate.ts";
import { assessChoice, type Offer } from "./alternatives.ts";
import { scanText, scanJson } from "./firewall.ts";
import { loadKeypair, lamportsForGel, sendPayment, explorerTx, classifySolanaError, balanceSol, RPC_URL } from "../payments/solana.ts";
import { tbcConfigFromEnv } from "../payments/tbc-client.ts";

const PORT = Number(process.env.CONTROL_PORT ?? 4000);
const SELF = process.env.CONTROL_URL ?? `http://localhost:${PORT}`;
const HOST = process.env.CONTROL_HOST ?? "127.0.0.1"; // dashboard + demo runner are local-only by default
const issuerKey = loadOrCreateKey("issuer", "issuer");
const merchantJwks = cachedJwks(`${MERCHANT_URL}/.well-known/jwks.json`, 30_000);
const solPayer = await loadKeypair("solana-payer"); // signer-only key, devnet test funds
const tbcMode = tbcConfigFromEnv().mode;
const agents = new Map<string, { agent_id: string; public_key: string; kid: string; registered_at: string }>();
const MERCHANTS: Record<string, string> = { [MERCHANT_ID]: MERCHANT_URL };
const now = () => Math.floor(Date.now() / 1000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const verifyAgent = agentPassportGuard({
  issuers: [{ iss: ISSUER, jwks: async () => [toJwk(issuerKey)] }],
  isRevoked: async (jti) => revocations.has(jti),
  onReject: (r) => void audit.append("control_plane_blocked", "control-plane", `rejected agent call: ${r.error}`, { error: r.error }),
});

// ---------------- Issuer ----------------
const mandateHash = (m: Mandate) =>
  hashObject({ mandate_id: m.mandate_id, principal: m.principal, budget_total: m.budget_total, per_purchase_cap: m.per_purchase_cap, approval_threshold: m.approval_threshold, categories: m.categories, merchants: m.merchants, rail: m.rail, intent: m.intent, expires_at: m.expires_at, passport_jti: m.passport_jti });

function issuePassport(m: Mandate): string {
  const claims: PassportClaims = {
    iss: ISSUER, sub: m.agent_id, principal: m.principal, mandate_id: m.mandate_id, cnf: { kid: m.agent_kid, x: m.agent_public_key },
    scope: { currency: "GEL", budget_total: m.budget_total, per_purchase_cap: m.per_purchase_cap, approval_threshold: m.approval_threshold, categories: m.categories, merchants: m.merchants, rails: [m.rail], intent: m.intent },
    iat: now(), exp: Math.floor(new Date(m.expires_at).getTime() / 1000), jti: m.passport_jti, nonce: nonce(8),
  };
  return signJws(claims, issuerKey, "agent-passport+jwt");
}
const passportsByMandate = new Map<string, string>();
// Mandates and issuer keys survive restarts; restore their derived runtime state too.
for (const m of mandates.all()) {
  passportsByMandate.set(m.mandate_id, issuePassport(m));
  if (!agents.has(m.agent_id)) agents.set(m.agent_id, {
    agent_id: m.agent_id, public_key: m.agent_public_key, kid: m.agent_kid, registered_at: m.created_at,
  });
}
// The local dashboard must be usable immediately after `npm run dev` on a fresh clone.
if (process.env.DEMO_ENDPOINTS !== "0" && agents.size === 0) {
  const key = loadOrCreateKey("agent", "agent");
  const agent_id = `agent:gudauri-shopper:${key.kid}`;
  agents.set(agent_id, { agent_id, public_key: key.publicKey, kid: key.kid, registered_at: new Date().toISOString() });
}

// ---------------- Merchant helpers ----------------
async function merchantCall(path: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(`${MERCHANT_URL}${path}`, body === undefined ? undefined : { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: r.status, json: (await r.json().catch(() => ({}))) as any };
}

/** Merchant-signed structured offers (no free text) for the choice check. */
async function signedOffers(): Promise<{ offers: Offer[]; ok: boolean }> {
  try {
    const r = await merchantCall("/api/offers");
    const v = verifyJws<{ merchant: string; offers: Offer[] }>(r.json.offers_jws, await merchantJwks());
    return v.ok && v.payload.merchant === MERCHANT_ID ? { offers: v.payload.offers, ok: true } : { offers: [], ok: false };
  } catch {
    return { offers: [], ok: false };
  }
}

// ---------------- Signer + payment rails ----------------
function signCartMandate(pr: PaymentRequest, m: Mandate, approvedBy: "gate" | "human") {
  const cart: CartMandateClaims = {
    iss: ISSUER, typ: "cart_mandate", mandate_id: m.mandate_id, passport_jti: m.passport_jti, merchant: pr.merchant, quote_id: pr.quote_id,
    cart_hash: hashObject(pr.quote), total: pr.total, currency: "GEL", rail: pr.rail, approved_by: approvedBy, mandate_hash: mandateHash(m), iat: now(), exp: now() + 900,
  };
  return { token: signJws(cart, issuerKey, "cart-mandate+jwt"), cart };
}

// Budget reservation: the gate reads `spent`, which only grows once a payment completes, so two concurrent approvals could both
// pass against the same remaining budget. Check-and-reserve is synchronous (no await in between), hence atomic in this process.
const inFlight = new Map<string, Map<string, number>>(); // mandate_id → payment_request_id → total
for (const p of payments.all().filter((p) => p.status === "paying")) {
  inFlight.set(p.mandate_id, (inFlight.get(p.mandate_id) ?? new Map()).set(p.id, p.total));
}
async function executePayment(prIn: PaymentRequest, approvedBy: "gate" | "human") {
  const pr = payments.get(prIn.id)!;
  const m = mandates.get(pr.mandate_id)!;
  const others = [...(inFlight.get(m.mandate_id) ?? new Map<string, number>()).entries()].filter(([id]) => id !== pr.id).map(([, t]) => t);
  if (round2(m.spent + others.reduce((s, t) => s + t, 0) + pr.total) > m.budget_total || m.purchases + others.length >= m.max_purchases) {
    pr.status = "denied";
    pr.gate = { decision: "deny", reasons: [...pr.gate.reasons, `concurrent payments would exceed the mandate (spent ${m.spent} + in flight ${round2(others.reduce((s, t) => s + t, 0))} + ${pr.total} > ${m.budget_total}, or purchase count)`] };
    payments.put(pr);
    audit.append("gate_deny", "mandate-gate", `${pr.total} GEL denied: another payment under this mandate is in flight and the budget cannot cover both`, { payment_request_id: pr.id, mandate_id: m.mandate_id });
    return;
  }
  inFlight.set(m.mandate_id, (inFlight.get(m.mandate_id) ?? new Map()).set(pr.id, pr.total));
  try { await executePaymentInner(pr, m, approvedBy); }
  catch {
    if (!pr.order_id && !pr.payment?.ref) {
      fail(pr, "Merchant unavailable before payment started. Restart the merchant and retry.");
    } else {
      // A lost response is not proof that no money moved. Keep the reservation and prohibit a new attempt.
      pr.payment = { ...(pr.payment ?? { rail: pr.rail, ref: "-", status: "unknown" }),
        error: "Payment status unknown after a service interruption. Check the merchant or bank before retrying." };
      payments.put(pr);
      audit.append("payment_interrupted", "signer", "Service interrupted; payment outcome unknown, budget remains reserved", { payment_request_id: pr.id, order_id: pr.order_id });
    }
  }
  finally { if (pr.status !== "paying") inFlight.get(m.mandate_id)?.delete(pr.id); }
}
async function executePaymentInner(pr: PaymentRequest, m: Mandate, approvedBy: "gate" | "human") {
  pr.status = "paying";
  pr.attempts = (pr.attempts ?? 0) + 1;
  const { token, cart } = signCartMandate(pr, m, approvedBy);
  pr.cart_mandate = token;
  payments.put(pr);
  audit.append("cart_mandate_signed", "signer", `cart mandate for ${pr.quote_id} (${pr.total} GEL, cart ${cart.cart_hash.slice(0, 10)}…, mandate ${cart.mandate_hash.slice(0, 10)}…) approved by ${approvedBy}, attempt ${pr.attempts}`, { payment_request_id: pr.id, cart_hash: cart.cart_hash, mandate_hash: cart.mandate_hash, mandate_id: m.mandate_id });

  const order = await merchantCall("/api/orders", { cart_mandate: token });
  if (order.status !== 200) return fail(pr, `merchant rejected order: ${order.json.error}`);
  pr.order_id = order.json.order_id;
  payments.put(pr);
  audit.append("order_created", "signer", `merchant accepted cart mandate → order ${pr.order_id}`, { payment_request_id: pr.id, order_id: pr.order_id });

  if (pr.rail === "tbc") {
    const method = m.tbc_rec_id ? { type: "saved_card" as const, rec_id: m.tbc_rec_id } : { type: "hosted" as const };
    const r = await merchantCall(`/api/orders/${pr.order_id}/pay`, { cart_mandate: token, method });
    if (r.status !== 200) return fail(pr, `merchant could not start TBC payment: ${r.json.error}`);
    const att = r.json.attempts?.at(-1);
    pr.payment = { rail: "tbc", ref: att?.pay_id ?? "-", status: att?.status ?? "?", approval_url: att?.approval_url };
    payments.put(pr);
    audit.append("payment_started_tbc", "signer", method.type === "saved_card"
      ? `TBC (${tbcMode}) charge on saved card ${m.tbc_rec_id} → ${pr.payment.ref} (pre-auth)`
      : `TBC (${tbcMode}) hosted checkout ${pr.payment.ref}: the human pays on TBC's page`, { payment_request_id: pr.id, order_id: pr.order_id, pay_id: pr.payment.ref, approval_url: att?.approval_url ?? null });
    const deadline = Date.now() + (method.type === "hosted" ? 12 * 60_000 : 30_000);
    while (Date.now() < deadline) {
      await sleep(700);
      const o = (await merchantCall(`/api/orders/${pr.order_id}`)).json;
      const last = o.attempts?.at(-1);
      pr.payment = { ...pr.payment!, ref: last?.pay_id ?? pr.payment!.ref, status: last?.status ?? pr.payment!.status, result_code: last?.result_code ?? undefined };
      payments.put(pr);
      if (o.status === "paid") return succeed(pr, m, `TBC ${tbcMode}: ${last?.status} (${last?.result_code ?? "approved"}), merchant captured the pre-authorization`);
      if (o.status === "payment_failed") return fail(pr, `TBC declined: ${last?.result_code ?? last?.status}`, last?.result_code);
    }
    return fail(pr, "TBC payment not completed in time (no callback / customer did not pay)");
  }

  // Solana devnet, x402: merchant answers 402 → signer checks the requirements against the approved cart → pays on-chain → retries.
  const first = await merchantCall(`/api/orders/${pr.order_id}/pay`, {});
  if (first.status !== 402) return fail(pr, `expected 402 Payment Required, got ${first.status}`);
  const req = first.json.accepts[0];
  const expected = lamportsForGel(pr.total);
  const memoOk = String(req.extra?.memo ?? "").includes(pr.order_id!) && String(req.extra?.memo).includes(cart.cart_hash.slice(0, 16)) && String(req.extra?.memo).includes(cart.mandate_hash.slice(0, 16));
  if (req.network !== "solana-devnet" || Number(req.maxAmountRequired) !== expected || !memoOk)
    return fail(pr, "x402 requirements do not match the approved cart (network/amount/memo)");
  audit.append("x402_payment_required", "merchant", `402 Payment Required: ${req.maxAmountRequired} lamports to ${req.payTo.slice(0, 8)}… on ${req.network}, memo binds order+cart+mandate`, { payment_request_id: pr.id, order_id: pr.order_id, requirements: req });
  const bal = await balanceSol(solPayer.publicKey).catch(() => null);
  if (bal !== null && bal * 1e9 < expected + 10_000)
    return fail(pr, `Solana payer has ${bal} devnet SOL, needs ${(expected + 10_000) / 1e9}. Fund ${solPayer.publicKey.toBase58()} at https://faucet.solana.com (devnet) and retry. Nothing was sent.`, "insufficient_funds");
  let sig: string;
  try {
    sig = await sendPayment(solPayer, new PublicKey(req.payTo), expected, req.extra.memo);
  } catch (e) {
    const code = classifySolanaError(e);
    return fail(pr, `Solana payment failed: ${code}`, code);
  }
  pr.payment = { rail: "solana", ref: sig, status: "submitted", explorer_url: explorerTx(sig), memo: req.extra.memo };
  payments.put(pr);
  audit.append("payment_sent_solana", "signer", `devnet tx ${sig.slice(0, 16)}… sent`, { payment_request_id: pr.id, signature: sig, explorer_url: explorerTx(sig) });
  const xPayment = Buffer.from(JSON.stringify({ x402Version: 1, scheme: "exact", network: "solana-devnet", payload: { signature: sig } })).toString("base64");
  const second = await merchantCall(`/api/orders/${pr.order_id}/pay`, {}, { "x-payment": xPayment });
  if (second.status !== 200) return fail(pr, `merchant could not verify on-chain payment: ${second.json.error}`);
  pr.payment.status = "verified_onchain";
  return succeed(pr, m, "merchant verified the devnet transaction on-chain before releasing the order");
}

/** Reconcile durable reservations from authoritative merchant status after timeout/restart. */
async function reconcilePayingPayments(){
  for(const pr of payments.all().filter(p=>p.status==="paying"&&p.rail==="tbc"&&p.order_id)){
    try{
      const r=await merchantCall(`/api/orders/${pr.order_id}`);
      if(r.status!==200)continue;
      pr.payment={...(pr.payment??{rail:"tbc",ref:"-",status:"unknown"}),status:r.json.attempts?.at(-1)?.status??pr.payment?.status??"unknown"};
      if(r.json.status==="paid"){
        pr.status="paying";payments.put(pr);
        succeed(pr,mandates.get(pr.mandate_id)!,`reconciled TBC ${tbcMode} merchant order after interruption`);
        inFlight.get(pr.mandate_id)?.delete(pr.id);
        audit.append("payment_reconciled", "signer", `reconciled ${pr.total} GEL payment after service interruption`,{payment_request_id:pr.id,order_id:pr.order_id});
      }else if(r.json.status==="payment_failed"){
        fail(pr,`TBC declined: ${r.json.attempts?.at(-1)?.result_code??"payment failed"}`,r.json.attempts?.at(-1)?.result_code);
        inFlight.get(pr.mandate_id)?.delete(pr.id);
      }else payments.put(pr);
    }catch{/* keep reservation until an authoritative result is available */}
  }
}

function succeed(pr: PaymentRequest, m: Mandate, note: string) {
  const fresh = mandates.get(m.mandate_id)!;
  fresh.spent = round2(fresh.spent + pr.total);
  fresh.purchases += 1;
  mandates.put(fresh);
  pr.status = "paid";
  payments.put(pr);
  audit.append("payment_paid", "signer", `paid ${pr.total} GEL via ${pr.rail.toUpperCase()} → order ${pr.order_id}: ${note}`, { payment_request_id: pr.id, order_id: pr.order_id, ref: pr.payment?.ref, explorer_url: pr.payment?.explorer_url ?? null, mandate_id: m.mandate_id });
}

function fail(pr: PaymentRequest, error: string, resultCode?: string) {
  pr.status = "failed";
  pr.payment = { ...(pr.payment ?? { rail: pr.rail, ref: "-", status: "failed" }), status: "failed", error, result_code: resultCode };
  payments.put(pr);
  audit.append("payment_failed", "signer", `${error} — nothing charged, budget untouched; the request can be retried`, { payment_request_id: pr.id, order_id: pr.order_id ?? null, result_code: resultCode ?? null });
}

// ---------------- Payment requests (from the agent) ----------------
async function gateFor(claims: { jti: string; mandate_id: string }, quote: Quote, quoteSigOk: boolean, rail: Rail, justification: string) {
  const m = mandates.get(claims.mandate_id);
  let choice;
  if (m) {
    const { offers, ok } = await signedOffers();
    choice = ok
      ? assessChoice({ items: quote.items, offers, intent: m.intent, allowedCategories: m.categories, budgetRemaining: round2(m.budget_total - m.spent), flaggedProducts: flagged.set(quote.merchant) })
      : { flags: ["could not fetch merchant-signed offers to compare the choice"], alternatives: [], considered: 0 };
  }
  const g = evaluate({ mandate: m, passportOk: true, passportJti: claims.jti, revoked: revocations.has(claims.jti), quote, quoteSignatureOk: quoteSigOk && !!MERCHANTS[quote.merchant], rail, choice });
  const out = scanText(justification ?? "");
  if (out.verdict !== "clean" && g.decision === "approve") {
    g.decision = "ask_human";
    g.reasons.push(`outbound firewall: agent justification looks manipulated (${[...new Set(out.findings.map((f) => f.rule))].join(", ")})`);
  }
  return { g, m, choice };
}

async function handlePaymentRequest(claims: PassportClaims, a: { quote_jws: string; justification: string; rail?: Rail }) {
  const decoded = decodeJwsUnsafe<Quote>(a.quote_jws);
  if (!decoded?.quote_id) return { error: "malformed quote_jws" };
  const existing = payments.byQuote(decoded.quote_id);
  if (existing && existing.status !== "failed") return publicView(existing); // idempotency: one live request per quote
  const qv = verifyJws<Quote>(a.quote_jws, await merchantJwks().catch(() => []));
  const quote = qv.ok ? qv.payload : decoded;
  const mandate = mandates.get(claims.mandate_id);
  const rail = a.rail ?? mandate?.rail ?? "tbc";
  const { g, m, choice } = await gateFor(claims, quote, qv.ok, rail, a.justification);

  const pr: PaymentRequest = existing ?? {
    id: `pr_${nonce(6)}`, mandate_id: claims.mandate_id, merchant: quote.merchant, quote_id: quote.quote_id, quote, quote_jws: a.quote_jws,
    items: quote.items.map((i) => ({ name: i.name, qty: i.qty, price: i.unit_price, category: i.category })), total: quote.total, currency: "GEL", rail,
    status: "pending_human", gate: { decision: g.decision, reasons: [] }, approval_summary: "", justification: "", attempts: 0, payment: null, created_at: new Date().toISOString(),
  };
  pr.status = g.decision === "approve" ? "approved" : g.decision === "deny" ? "denied" : "pending_human";
  pr.gate = { decision: g.decision, reasons: g.reasons };
  pr.approval_summary = m ? approvalSummary(m, quote, rail, g.reasons, choice) : "";
  pr.approval = m ? approvalCard(m, quote, rail, g.reasons, choice) : undefined;
  pr.justification = String(a.justification ?? "").slice(0, 1000);
  payments.put(pr);
  const tag = g.decision === "approve" ? "gate_approve" : g.decision === "deny" ? "gate_deny" : "gate_ask_human";
  audit.append(tag, "mandate-gate", `${existing ? "retry: " : ""}${pr.total} GEL at ${pr.merchant}: ${g.reasons.join("; ")}`, { payment_request_id: pr.id, quote_id: pr.quote_id, mandate_id: pr.mandate_id, checks: g.checks, alternatives: choice?.alternatives ?? [] });
  if (pr.status === "pending_human" && pr.approval) void telegram?.notify(pr.id, pr.approval, pr.justification);
  if (g.decision === "approve") await Promise.race([executePayment(pr, "gate"), sleep(20_000)]);
  return publicView(payments.get(pr.id)!);
}

const publicView = (p: PaymentRequest) => ({
  payment_request_id: p.id, status: p.status, total: p.total, currency: p.currency, rail: p.rail, gate_decision: p.gate.decision, reasons: p.gate.reasons,
  alternatives: p.approval?.alternatives ?? [], order_id: p.order_id ?? null, payment: p.payment, attempts: p.attempts,
  next_step:
    p.status === "pending_human" ? "Waiting for the human to approve in the dashboard. Poll get_payment_status."
    : p.status === "paying" ? (p.payment?.approval_url ? "Waiting for the human to pay on TBC's checkout page. Poll get_payment_status." : "Payment in progress. Poll get_payment_status.")
    : p.status === "denied" ? "Denied by the mandate gate. Do not work around it; explain to the user."
    : p.status === "failed" ? "Payment failed; nothing was charged. Tell the user. The same quote can be retried with request_payment after the user fixes the cause (e.g. another card)."
    : undefined,
});

async function doRefund(orderId: string, reason: string, by: "agent" | "user", mandateId?: string) {
  const pr = payments.byOrder(orderId);
  if (!pr || (mandateId && pr.mandate_id !== mandateId)) return { error: "order not found under this mandate" };
  if (pr.status !== "paid") return { error: `order not refundable (status ${pr.status})` };
  const auth = signJws({ iss: ISSUER, typ: "refund_authorization", order_id: orderId, reason, requested_by: by, iat: now(), exp: now() + 300 }, issuerKey, "refund+jwt");
  audit.append("refund_requested", by, `refund requested for ${orderId}: ${reason}`, { order_id: orderId, payment_request_id: pr.id });
  const r = await merchantCall(`/api/orders/${orderId}/refund`, { refund_authorization: auth });
  if (r.status !== 200) {
    audit.append("refund_failed", "merchant", `refund failed: ${r.json.error}`, { order_id: orderId, payment_request_id: pr.id });
    return { error: r.json.error };
  }
  pr.status = "refunded";
  pr.refund = { ref: r.json.refund?.ref ?? "", explorer_url: r.json.refund?.explorer_url, reason, at: new Date().toISOString() };
  payments.put(pr);
  const m = mandates.get(pr.mandate_id)!;
  m.spent = round2(Math.max(0, m.spent - pr.total));
  m.purchases = Math.max(0, m.purchases - 1);
  mandates.put(m);
  audit.append("refund_completed", "signer", `refunded ${pr.total} GEL for ${orderId} via ${pr.rail.toUpperCase()}; budget restored`, { order_id: orderId, payment_request_id: pr.id, refund: pr.refund });
  return { status: "refunded", order_id: orderId, refund: pr.refund };
}

function buildAgentMcp(claims: PassportClaims) {
  const mcp = new McpServer({ name: "agent-passport-control-plane", version: "1.1.0" });
  const json = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v, null, 2) }] });
  mcp.registerTool("get_my_mandate", { description: "What the user allowed you to do and what they want: budget, remaining budget, categories, merchants, thresholds, expiry, and the shopping intent (product type, preference)." }, async () => {
    const m = mandates.get(claims.mandate_id);
    if (!m) return json({ error: "no mandate" });
    return json({ principal: m.principal, budget_total: m.budget_total, remaining: round2(m.budget_total - m.spent), per_purchase_cap: m.per_purchase_cap, auto_approve_up_to: m.approval_threshold, categories: m.categories, merchants: m.merchants, rail: m.rail, purchases_left: m.max_purchases - m.purchases, expires_at: m.expires_at, revoked: m.revoked, intent: m.intent });
  });
  mcp.registerTool("request_payment", {
    description: "Ask the control plane to pay for a merchant-signed quote. You never hold payment keys. The mandate gate decides: paid, denied, pending human approval, or failed.",
    inputSchema: { quote_jws: z.string().describe("quote_jws returned by the merchant's create_quote"), justification: z.string().describe("why this product fits the user's request (shown to the human)"), rail: z.enum(["tbc", "solana"]).optional() },
  }, async (a) => json(await handlePaymentRequest(claims, a)));
  mcp.registerTool("get_payment_status", { description: "Status of a payment request.", inputSchema: { payment_request_id: z.string() } }, async ({ payment_request_id }) => {
    await sleep(1500); // gentle backoff for polling agents
    const p = payments.get(payment_request_id);
    return json(p && p.mandate_id === claims.mandate_id ? publicView(p) : { error: "not_found" });
  });
  mcp.registerTool("request_refund", { description: "Request a refund for a paid order (e.g. item defective / not delivered).", inputSchema: { order_id: z.string(), reason: z.string() } }, async (a) => json(await doRefund(a.order_id, a.reason, "agent", claims.mandate_id)));
  return mcp;
}

// ---------------- HTTP ----------------
const app = new Hono();

// Browser-attack guard (CSRF + DNS rebinding): the dashboard API changes money-relevant state, so a web page the user happens to visit
// must not be able to drive it. Non-browser clients (agent, merchant, scripts) send no Origin header and are unaffected.
const SELF_HOST = new URL(SELF).host;
const LOCAL_HOSTS = new Set([SELF_HOST, `localhost:${PORT}`, `127.0.0.1:${PORT}`, `[::1]:${PORT}`]);
app.use("*", async (c, next) => {
  if (!LOCAL_HOSTS.has(c.req.header("host") ?? "")) return c.json({ error: "bad host" }, 403);
  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    const origin = c.req.header("origin");
    if (origin && new URL(origin).host !== c.req.header("host")) return c.json({ error: "cross-origin request refused" }, 403);
    if (c.req.path !== "/mcp" && !(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json")) return c.json({ error: "content-type must be application/json" }, 415);
    if (c.req.path !== "/mcp") {
      try {
        const body = await c.req.raw.clone().json();
        if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "JSON object required" }, 400);
      } catch { return c.json({ error: "invalid JSON body" }, 400); }
    }
  }
  await next();
});
const PUBLIC = join(process.cwd(), "public");
const TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json" };
app.get("/", (c) => c.html(readFileSync(join(PUBLIC, "index.html"), "utf8")
  .replace('href="http://localhost:4001/shop"', `href="${MERCHANT_URL.replace(/[&"<>]/g, (ch) => ({ "&": "&amp;", '"': "&quot;", "<": "&lt;", ">": "&gt;" })[ch]!)}\/shop"`)));
app.get("/assets/*", (c) => {
  const f = normalize(join(PUBLIC, c.req.path));
  if (!f.startsWith(PUBLIC) || !existsSync(f)) return c.text("not found", 404);
  return c.body(readFileSync(f), 200, { "content-type": TYPES[extname(f)] ?? "application/octet-stream" });
});
app.get("/.well-known/jwks.json", (c) => c.json({ keys: [toJwk(issuerKey)] }));
app.get("/api/revocations", (c) => c.json({ revoked: revocations.all() }));
app.get("/api/passports/:jti/status", (c) => c.json({ jti: c.req.param("jti"), revoked: revocations.has(c.req.param("jti")) }));

app.post("/api/agents/register", async (c) => {
  const b = await c.req.json<{ agent_id: string; public_key: string; kid: string }>();
  const known = agents.get(b.agent_id);
  agents.set(b.agent_id, { ...b, registered_at: new Date().toISOString() });
  if (!known || known.kid !== b.kid) audit.append("agent_registered", "agent", `agent ${b.agent_id} registered public key ${b.kid}`, { agent_id: b.agent_id, kid: b.kid });
  return c.json({ ok: true });
});
app.get("/api/agents", (c) => c.json([...agents.values()]));

const intentFrom = (b: any): Intent => ({
  ...(b?.product_type ? { product_type: String(b.product_type) } : {}),
  preference: ["cheapest", "best_rated", "balanced"].includes(b?.preference) ? b.preference : "balanced",
  ...(b?.max_price ? { max_price: Number(b.max_price) } : {}),
  ...(b?.min_rating ? { min_rating: Number(b.min_rating) } : {}),
  ...(b?.note ? { note: String(b.note).slice(0, 200) } : {}),
});
const LEGACY_CARDS: Record<string, string> = { "4111111111111111": "rec_demo_visa_ok", "5555555555554444": "rec_demo_mc_ok", "4000000000000002": "rec_demo_insufficient", "4000000000000069": "rec_demo_expired" };

app.post("/api/mandates", async (c) => {
  const b = await c.req.json<any>();
  const parsed = mandateInput.safeParse(b);
  if (!parsed.success) return c.json({ error: "invalid mandate", issues: parsed.error.issues.map((i) => ({ field: i.path.join("."), message: i.message })) }, 400);
  const agent = b.agent_id ? agents.get(b.agent_id) : [...agents.values()].at(-1);
  if (!agent) return c.json({ error: "no registered agent; run `npm run agent -- --register` once" }, 400);
  const rec = b.tbc_rec_id === null || b.tbc_rec_id === "hosted" ? null : String(b.tbc_rec_id ?? LEGACY_CARDS[b.test_card] ?? "rec_demo_visa_ok");
  const m: Mandate = {
    mandate_id: `mnd_${nonce(6)}`, principal: String(b.principal ?? "Nino (demo user)").slice(0, 60), agent_id: agent.agent_id, agent_public_key: agent.public_key, agent_kid: agent.kid,
    currency: "GEL", budget_total: Number(b.budget_total ?? 150), spent: 0, per_purchase_cap: Number(b.per_purchase_cap ?? b.budget_total ?? 150),
    approval_threshold: Number(b.approval_threshold ?? 100), categories: (b.categories ?? ["ski"]).map(String), merchants: (b.merchants ?? [MERCHANT_ID]).map(String),
    rail: b.rail === "solana" ? "solana" : "tbc", tbc_rec_id: rec, intent: intentFrom(b.intent ?? b), max_purchases: Number(b.max_purchases ?? 1), purchases: 0,
    expires_at: new Date(Date.now() + Number(b.expires_in_hours ?? 48) * 3600_000).toISOString(), revoked: false, passport_jti: `pp_${nonce(8)}`, created_at: new Date().toISOString(),
  };
  mandates.put(m);
  const passport = issuePassport(m);
  passportsByMandate.set(m.mandate_id, passport);
  audit.append("passport_issued", "issuer", `passport ${m.passport_jti} for ${m.principal}: ${m.budget_total} GEL, [${m.categories.join(",")}]${m.intent.product_type ? `, wants ${m.intent.product_type}` : ""} (${m.intent.preference}), ${m.rail}${m.rail === "tbc" ? ` (${m.tbc_rec_id ?? "hosted checkout"})` : ""}, expires ${m.expires_at.slice(0, 16)}`, { mandate_id: m.mandate_id, jti: m.passport_jti });
  return c.json({ mandate: m, passport, mandate_hash: mandateHash(m) });
});

app.get("/api/agents/:agentId/passport", (c) => {
  // newest active mandate wins: the passport the user issued last is the one the agent uses
  const m = mandates.all().filter((x) => x.agent_id === c.req.param("agentId") && !x.revoked && new Date(x.expires_at) > new Date() && passportsByMandate.has(x.mandate_id))
    .sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
  if(!m)return c.json({ error: "no active passport" },404);
  return c.json({ passport: passportsByMandate.get(m.mandate_id), mandate_id: m.mandate_id });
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

// The user switches the card the signer may charge (e.g. after a decline). Recorded in the audit log.
app.post("/api/mandates/:id/payment-method", async (c) => {
  const m = mandates.get(c.req.param("id"));
  if (!m) return c.json({ error: "not_found" }, 404);
  const { tbc_rec_id } = await c.req.json<{ tbc_rec_id: string | null }>();
  m.tbc_rec_id = tbc_rec_id === "hosted" ? null : tbc_rec_id;
  mandates.put(m);
  audit.append("payment_method_changed", "user", `user set TBC payment method to ${m.tbc_rec_id ?? "hosted checkout"}`, { mandate_id: m.mandate_id });
  return c.json({ ok: true, tbc_rec_id: m.tbc_rec_id });
});

// Human decision on a pending payment (dashboard or Telegram). The human can lift soft limits (threshold, cap,
// choice check), never hard ones (budget, category, revocation, expiry, signatures).
async function decide(id: string, decision: "approve" | "deny", via: string): Promise<{ error?: string; status?: number; view?: ReturnType<typeof publicView> }> {
  const pr = payments.get(id);
  if (!pr) return { error: "not_found", status: 404 };
  if (pr.status !== "pending_human") return { error: `not pending (status ${pr.status})`, status: 409 };
  const m = mandates.get(pr.mandate_id);
  if (decision === "approve") {
    const g = evaluate({ mandate: m, passportOk: true, passportJti: m?.passport_jti ?? "", revoked: m ? revocations.has(m.passport_jti) : true, quote: pr.quote, quoteSignatureOk: true, rail: pr.rail });
    if (g.decision === "deny") {
      pr.status = "denied";
      pr.gate.reasons.push(`human approved, but hard limits still fail: ${g.reasons.join("; ")}`);
      payments.put(pr);
      audit.append("human_approval_overruled", "mandate-gate", `human approved but a hard limit fails: ${g.reasons.join("; ")}`, { payment_request_id: pr.id });
      return { view: publicView(pr) };
    }
    audit.append("human_approved", "user", `human approved ${pr.total} GEL at ${pr.merchant} (${via})`, { payment_request_id: pr.id });
    pr.status = "approved";
    payments.put(pr);
    void executePayment(pr, "human");
  } else {
    pr.status = "denied";
    payments.put(pr);
    audit.append("human_denied", "user", `human denied ${pr.total} GEL at ${pr.merchant} (${via})`, { payment_request_id: pr.id });
  }
  return { view: publicView(pr) };
}

app.post("/api/payments/:id/decision", async (c) => {
  const { decision } = await c.req.json<{ decision: "approve" | "deny" }>();
  if (decision !== "approve" && decision !== "deny") return c.json({ error: "decision must be approve or deny" }, 400);
  const r = await decide(c.req.param("id"), decision === "approve" ? "approve" : "deny", "dashboard");
  return r.error ? c.json({ error: r.error }, r.status as 404 | 409) : c.json(r.view);
});

// User-initiated refund from the dashboard (e.g. the item arrived damaged).
app.post("/api/orders/:id/refund", async (c) => {
  const { reason } = await c.req.json<{ reason?: string }>().catch(() => ({ reason: undefined }));
  const r = await doRefund(c.req.param("id"), reason ?? "refund requested by user", "user");
  return c.json(r, "error" in r ? 409 : 200);
});

// Inbound firewall, called by the agent runtime (deterministic code, not the LLM) on every piece of merchant data.
// Each product object is scanned on its own, so a flag is tied to a product id (used by the gate's choice check).
app.post("/api/firewall/scan", async (c) => {
  const b = await c.req.json<{ data: unknown; source: string; merchant?: string }>();
  const merchant = b.merchant ?? MERCHANT_ID;
  const { result, sanitized } = scanJson(b.data);
  const flaggedIds: string[] = [];
  const walk = (v: unknown) => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      if (typeof o.id === "string") {
        const r = scanJson(o).result;
        if (r.verdict !== "clean") {
          flaggedIds.push(o.id);
          flagged.add(merchant, o.id, [...new Set(r.findings.map((f) => f.rule))]);
        }
      }
      Object.values(o).forEach(walk);
    }
  };
  walk(b.data);
  if (result.verdict !== "clean")
    audit.append(result.verdict === "blocked" ? "firewall_quarantine" : "firewall_suspicious", "agent-firewall",
      `${result.verdict}: ${[...new Set(result.findings.map((f) => f.rule))].join(", ")} in ${b.source}${flaggedIds.length ? ` (product ${flaggedIds.join(", ")})` : ""}; stripped before the agent saw it`,
      { source: b.source, merchant, product_ids: flaggedIds, findings: result.findings.slice(0, 8) });
  return c.json({ verdict: result.verdict, score: result.score, findings: result.findings, flagged_product_ids: flaggedIds, sanitized });
});

app.post("/api/ingest/merchant-event", async (c) => {
  const { event } = await c.req.json<{ event: string }>();
  const v = verifyJws<{ iss: string; type: string; summary: string; data: object }>(event, await merchantJwks().catch(() => []));
  if (!v.ok) return c.json({ error: "bad merchant signature" }, 401);
  audit.append(v.payload.type, `merchant:${v.payload.iss}`, v.payload.summary, v.payload.data);
  return c.json({ ok: true });
});

// Agent step reports (signed like any other agent call) so the dashboard can show the agent's trail.
app.post("/api/agent-events", async (c) => {
  const v = await verifyAgent(c.req.raw);
  if (!v.ok) return c.json({ error: v.error }, v.status);
  const b = (await c.req.json()) as { summary: string; kind?: string; data?: object };
  audit.append(b.kind === "answer" ? "agent_answer" : "agent_step", "agent", String(b.summary).slice(0, 600), { mandate_id: v.claims.mandate_id, ...(b.data ?? {}) });
  return c.json({ ok: true });
});

const merchantsView = () => {
  const f = flagged.all();
  return Object.keys(MERCHANTS).map((id) => {
    const evs = audit.recent(1000).filter((e) => e.actor === `merchant:${id}` || (e.data as any)?.merchant === id);
    const paid = payments.all().filter((p) => p.merchant === id && (p.status === "paid" || p.status === "refunded"));
    return {
      merchant: id, flagged_products: f.filter((x) => x.merchant === id), orders: paid.length, refunds: paid.filter((p) => p.status === "refunded").length,
      bot_blocks: evs.filter((e) => e.type === "bot_wall_blocked").length,
      status: f.filter((x) => x.merchant === id).length >= 3 ? "suspended" : f.some((x) => x.merchant === id) ? "watch" : "trusted",
    };
  });
};

app.get("/api/state", async (c) => c.json({
  mandates: mandates.all(),
  payments: payments.all().map(({ quote_jws, cart_mandate, quote, ...p }) => p),
  events: audit.recent(250).map(({ prev_hash, ...e }) => e),
  chain: audit.verifyChain(),
  merchants: merchantsView(),
  agents: [...agents.values()],
  config: { tbc_mode: tbcMode, solana_rpc: RPC_URL, solana_payer: solPayer.publicKey.toBase58(), llm_model: process.env.LLM_MODEL ?? "qwen3-coder:30b" },
}));
app.get("/api/audit", (c) => c.json(audit.recent(1000)));
app.get("/api/audit/verify", (c) => c.json(audit.verifyChain()));
app.get("/api/solana", async (c) => c.json({ payer: solPayer.publicKey.toBase58(), balance_sol: await balanceSol(solPayer.publicKey).catch(() => null), faucet: "https://faucet.solana.com", rpc: RPC_URL }));

// Dispute bundle: everything a human (or bank) needs to judge what the agent did.
app.get("/api/orders/:id/dispute-bundle", async (c) => {
  const pr = payments.byOrder(c.req.param("id"));
  if (!pr) return c.json({ error: "not_found" }, 404);
  const m = mandates.get(pr.mandate_id)!;
  const merchantOrder = (await merchantCall(`/api/orders/${pr.order_id}`).catch(() => ({ json: null }))).json;
  const trail = [...audit.forRef(pr.id), ...audit.forRef(pr.order_id!), ...audit.forRef(pr.quote_id)].sort((a, b) => a.seq - b.seq).filter((e, i, arr) => arr.findIndex((x) => x.seq === e.seq) === i);
  return c.json({
    generated_at: new Date().toISOString(), order_id: pr.order_id, status: pr.status,
    mandate: m, mandate_hash: mandateHash(m), passport: passportsByMandate.get(m.mandate_id) ?? null,
    signed_quote: pr.quote_jws, cart_mandate: pr.cart_mandate, cart_hash: hashObject(pr.quote),
    agent_justification: pr.justification, gate: pr.gate, approval_card: pr.approval, payment: pr.payment, refund: pr.refund ?? null,
    merchant_order: merchantOrder, flagged_products_at_merchant: flagged.all().filter((f) => f.merchant === pr.merchant),
    audit_trail: trail, chain: audit.verifyChain(),
    how_to_verify: "Verify passport/cart_mandate with /.well-known/jwks.json (EdDSA), the quote with the merchant's JWKS, and the audit_trail hashes with /api/audit/verify.",
  });
});

// Agent-facing MCP endpoint: same verification as the merchant's bot wall.
app.all("/mcp", async (c) => {
  const v = await verifyAgent(c.req.raw);
  if (!v.ok) return c.json({ error: v.error }, v.status);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await buildAgentMcp(v.claims as PassportClaims).connect(transport);
  return transport.handleRequest(c.req.raw);
});

// ---------------- Demo runner (local only): run the agent / attack suite from the dashboard ----------------
type Run = { id: string; kind: "agent" | "attacks"; status: "running" | "done" | "failed"; started: string; lines: string[]; results: unknown[] };
const runs = new Map<string, Run>();
const TSX = join(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs");
function startRun(kind: Run["kind"], args: string[]) {
  const run: Run = { id: `run_${nonce(4)}`, kind, status: "running", started: new Date().toISOString(), lines: [], results: [] };
  runs.set(run.id, run);
  const child = spawn(process.execPath, [TSX, ...args], { cwd: process.cwd(), env: { ...process.env, FORCE_COLOR: "0" } }); // argv only, no shell
  let buf = "";
  const onData = (d: Buffer) => {
    buf += d.toString("utf8");
    const parts = buf.split(/\r?\n/);
    buf = parts.pop() ?? "";
    for (const line of parts) {
      if (line.startsWith("@@RESULT ")) { try { run.results.push(JSON.parse(line.slice(9))); } catch { /* ignore */ } continue; }
      if (line.trim() && !/ExperimentalWarning|trace-warnings/.test(line)) run.lines.push(line);
    }
    if (run.lines.length > 400) run.lines.splice(0, run.lines.length - 400);
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  child.on("close", (code) => { run.status = code === 0 ? "done" : "failed"; });
  return run;
}
const demoEnabled = process.env.DEMO_ENDPOINTS !== "0";
app.post("/api/demo/run-agent", async (c) => {
  if (!demoEnabled) return c.json({ error: "demo endpoints disabled" }, 403);
  const { task, no_firewall } = await c.req.json<{ task: string; no_firewall?: boolean }>();
  const t = String(task ?? "").slice(0, 400);
  if (!t.trim()) return c.json({ error: "task required" }, 400);
  return c.json(startRun("agent", ["src/agent/cli.ts", ...(no_firewall ? ["--no-firewall"] : []), t]));
});
app.post("/api/demo/run-attacks", (c) => (demoEnabled ? c.json(startRun("attacks", ["scripts/attacks.ts", "--json"])) : c.json({ error: "demo endpoints disabled" }, 403)));
app.get("/api/demo/latest/:kind", (c) => {
  const r = [...runs.values()].filter((x) => x.kind === c.req.param("kind")).at(-1);
  return r ? c.json(r) : c.json({ error: "not_found" }, 404);
});
app.get("/api/demo/runs/:id", (c) => {
  const r = runs.get(c.req.param("id"));
  return r ? c.json(r) : c.json({ error: "not_found" }, 404);
});

const telegram = startTelegramApprovals((id, d) => decide(id, d, "telegram").then((r) => r.error ?? r.view?.status ?? ""), (e) => audit.append("telegram_error", "control-plane", e));

serve({ fetch: app.fetch, port: PORT, hostname: HOST }, () => {
  audit.append("control_plane_started", "control-plane", `control plane up; issuer key ${issuerKey.kid}; TBC ${tbcMode}; audit chain ${audit.verifyChain().ok ? "intact" : "BROKEN"}`);
  console.log(`Control plane + dashboard on ${SELF}   TBC: ${tbcMode}   Solana devnet payer: ${solPayer.publicKey.toBase58()}`);
  void reconcilePayingPayments();
  setInterval(()=>void reconcilePayingPayments(),2_000).unref();
});
