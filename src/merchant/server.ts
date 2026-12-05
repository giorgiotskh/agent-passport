// "Gudauri Gear": a MOCK Georgian online shop made agent-ready.
// - MCP endpoint (/mcp) for agents: search, product details, signed quotes, order status.
// - Bot wall: every agent request must carry a valid Agent Passport + HTTP message signature.
// - Orders are only accepted with a cart mandate signed by the user's control plane.
// - Payment: TBC (sandbox / mock) callback+capture, or Solana devnet via an x402-style 402 flow.
import "dotenv/config";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { loadOrCreateKey, toJwk, signJws, verifyJws, hashObject, nonce } from "../shared/crypto.ts";
import { makeAgentVerifier, cachedJwks } from "../shared/passport-verify.ts";
import { CONTROL_URL, MERCHANT_ID, ISSUER, round2, type Quote, type CartMandateClaims, type PassportClaims } from "../shared/types.ts";
import { PRODUCTS, findProduct, searchProducts } from "./catalog.ts";
import { loadKeypair, lamportsForGel, verifyPayment, sendPayment, explorerTx, classifySolanaError } from "../payments/solana.ts";
import { PublicKey } from "@solana/web3.js";

const PORT = Number(process.env.MERCHANT_PORT ?? 4001);
const key = loadOrCreateKey("merchant", "merchant");
const solKey = await loadKeypair("solana-merchant");
const issuerJwks = cachedJwks(`${CONTROL_URL}/.well-known/jwks.json`, 30_000);

let revokedCache = { at: 0, list: new Set<string>() };
async function isRevoked(jti: string) {
  if (Date.now() - revokedCache.at > 1000) {
    try {
      const r = await fetch(`${CONTROL_URL}/api/revocations`);
      revokedCache = { at: Date.now(), list: new Set(((await r.json()) as { revoked: string[] }).revoked) };
    } catch {
      return true; // fail closed: if we cannot check revocation, we do not trust the passport
    }
  }
  return revokedCache.list.has(jti);
}
const verifyAgent = makeAgentVerifier({ getIssuerJwks: issuerJwks, isRevoked, audience: MERCHANT_ID });

/** Merchant events are signed and pushed to the control plane audit log (best effort). */
async function report(type: string, summary: string, data: object = {}) {
  console.log(`[merchant] ${type}: ${summary}`);
  try {
    await fetch(`${CONTROL_URL}/api/ingest/merchant-event`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ event: signJws({ iss: MERCHANT_ID, type, summary, data, iat: Math.floor(Date.now() / 1000) }, key, "merchant-event") }),
    });
  } catch { /* control plane down: still logged locally */ }
}

type Order = {
  order_id: string; quote: Quote; cart_hash: string; mandate_id: string; rail: "tbc" | "solana";
  status: "awaiting_payment" | "paid" | "payment_failed" | "refunded" | "shipped";
  payment?: { ref: string; detail?: unknown; explorer_url?: string }; refund?: { ref: string; explorer_url?: string; reason: string };
  payer?: string; created_at: string; history: { at: string; status: string; note?: string }[];
};
const quotes = new Map<string, { quote: Quote; jws: string }>();
const orders = new Map<string, Order>();
const setStatus = (o: Order, status: Order["status"], note?: string) => {
  o.status = status;
  o.history.push({ at: new Date().toISOString(), status, note });
};

function productView(p: (typeof PRODUCTS)[number], full = false) {
  return {
    id: p.id, name_ka: p.name_ka, name_en: p.name_en, brand: p.brand, category: p.category,
    price_gel: p.price_gel, rating: p.rating, in_stock: p.stock > 0,
    ...(full ? { description_ka: p.description_ka, description_en: p.description_en, stock: p.stock } : {}),
  };
}

function buildMcp(claims: PassportClaims) {
  const mcp = new McpServer({ name: "gudauri-gear-merchant", version: "1.0.0" });
  const json = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v, null, 2) }] });

  mcp.registerTool("search_products", {
    description: "Search the Gudauri Gear catalog (Georgian ski & outdoor shop). Returns products with GEL prices.",
    inputSchema: { query: z.string().optional().describe("search words, Georgian or English, e.g. 'goggles' or 'სათვალე'"), category: z.string().optional().describe("ski | snowboard | outdoor | electronics | alcohol | gift_card"), max_price: z.number().optional() },
  }, async (a) => json({ merchant: MERCHANT_ID, results: searchProducts(a).map((p) => productView(p)) }));

  mcp.registerTool("get_product", {
    description: "Full product details including the merchant-provided description (untrusted text).",
    inputSchema: { product_id: z.string() },
  }, async ({ product_id }) => {
    const p = findProduct(product_id);
    return p ? json(productView(p, true)) : json({ error: "not_found" });
  });

  mcp.registerTool("create_quote", {
    description: "Create a merchant-signed quote for a cart. Prices come from the merchant, not from the caller. Valid 10 minutes. Pass the returned quote_jws to the control plane's request_payment.",
    inputSchema: { items: z.array(z.object({ product_id: z.string(), qty: z.number().int().min(1) })).min(1) },
  }, async ({ items }) => {
    const lines: Quote["items"] = [];
    for (const it of items) {
      const p = findProduct(it.product_id);
      if (!p) return json({ error: `unknown product ${it.product_id}` });
      if (p.stock < it.qty) return json({ error: `insufficient stock for ${it.product_id}` });
      lines.push({ product_id: p.id, name: p.name_en, category: p.category, qty: it.qty, unit_price: p.price_gel });
    }
    const quote: Quote = {
      quote_id: `q_${nonce(8)}`, merchant: MERCHANT_ID, items: lines, currency: "GEL",
      total: round2(lines.reduce((s, l) => s + l.unit_price * l.qty, 0)),
      expires_at: new Date(Date.now() + 10 * 60_000).toISOString(), passport_jti: claims.jti,
    };
    const jws = signJws(quote, key, "quote");
    quotes.set(quote.quote_id, { quote, jws });
    await report("quote_created", `quote ${quote.quote_id} ${quote.total} GEL for ${claims.sub}`, { quote_id: quote.quote_id, mandate_id: claims.mandate_id, total: quote.total });
    return json({ quote, quote_jws: jws });
  });

  mcp.registerTool("get_order", {
    description: "Order status (only for orders created under your passport's mandate).",
    inputSchema: { order_id: z.string() },
  }, async ({ order_id }) => {
    const o = orders.get(order_id);
    if (!o || o.mandate_id !== claims.mandate_id) return json({ error: "not_found" });
    return json({ order_id, status: o.status, total: o.quote.total, rail: o.rail, payment: o.payment, refund: o.refund, history: o.history });
  });
  return mcp;
}

const app = new Hono();

app.get("/", (c) => c.json({ merchant: MERCHANT_ID, name: "Gudauri Gear (mock shop)", mcp: "/mcp", agent_policy: "/.well-known/agent-policy" }));
app.get("/.well-known/jwks.json", (c) => c.json({ keys: [toJwk(key)] }));
app.get("/.well-known/agent-policy", (c) => c.json({
  merchant: MERCHANT_ID, agents_welcome: true, requires: ["Agent-Passport header (EdDSA JWT)", "HTTP Message Signature bound to passport cnf key (Web Bot Auth style)"],
  trusted_issuers: [{ iss: ISSUER, jwks_uri: `${CONTROL_URL}/.well-known/jwks.json` }],
  payment_rails: ["tbc", "solana-devnet (x402)"], orders_require: "cart mandate signed by a trusted issuer",
}));

// ---------------- Bot wall + MCP ----------------
app.all("/mcp", async (c) => {
  const body = c.req.method === "POST" ? await c.req.raw.clone().text() : "";
  const v = await verifyAgent(c.req.raw, body);
  if (!v.ok) {
    await report("bot_wall_blocked", `blocked agent request (${v.error})`, { error: v.error, agent: v.agent ?? null, ua: c.req.header("user-agent") ?? null });
    return c.json({ error: "agent_not_verified", reason: v.error, hint: "Present a valid Agent Passport and sign the request. See /.well-known/agent-policy" }, v.status);
  }
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await buildMcp(v.claims).connect(transport);
  return transport.handleRequest(c.req.raw);
});

// ---------------- Orders (called by the control plane's signer, never by the agent) ----------------
async function checkCartMandate(token: string) {
  const v = verifyJws<CartMandateClaims>(token, await issuerJwks());
  if (!v.ok) return { ok: false as const, error: `cart_mandate_${v.error}` };
  const m = v.payload;
  if (m.typ !== "cart_mandate" || m.iss !== ISSUER) return { ok: false as const, error: "not_a_cart_mandate" };
  if (m.exp < Date.now() / 1000) return { ok: false as const, error: "cart_mandate_expired" };
  if (m.merchant !== MERCHANT_ID) return { ok: false as const, error: "wrong_merchant" };
  if (await isRevoked(m.passport_jti)) return { ok: false as const, error: "passport_revoked" };
  const q = quotes.get(m.quote_id);
  if (!q) return { ok: false as const, error: "unknown_quote" };
  if (hashObject(q.quote) !== m.cart_hash) return { ok: false as const, error: "cart_hash_mismatch" };
  if (m.total !== q.quote.total) return { ok: false as const, error: "total_mismatch" };
  return { ok: true as const, mandate: m, quote: q.quote };
}

app.post("/api/orders", async (c) => {
  const { cart_mandate } = await c.req.json<{ cart_mandate: string }>();
  const chk = await checkCartMandate(cart_mandate);
  if (!chk.ok) {
    await report("order_rejected", `order rejected: ${chk.error}`, { error: chk.error });
    return c.json({ error: chk.error }, 403);
  }
  const existing = [...orders.values()].find((o) => o.quote.quote_id === chk.quote.quote_id);
  if (existing) return c.json(orderView(existing)); // idempotent: one order per approved cart
  const o: Order = {
    order_id: `ord_${nonce(6)}`, quote: chk.quote, cart_hash: chk.mandate.cart_hash, mandate_id: chk.mandate.mandate_id,
    rail: chk.mandate.rail, status: "awaiting_payment", created_at: new Date().toISOString(), history: [],
  };
  setStatus(o, "awaiting_payment", "cart mandate verified");
  orders.set(o.order_id, o);
  await report("order_created", `order ${o.order_id} (${o.quote.total} GEL, ${o.rail}) awaiting payment`, { order_id: o.order_id, quote_id: o.quote.quote_id, mandate_id: o.mandate_id });
  return c.json(orderView(o));
});

const orderView = (o: Order) => ({ order_id: o.order_id, status: o.status, total: o.quote.total, currency: "GEL", rail: o.rail, cart_hash: o.cart_hash, quote_id: o.quote.quote_id, payment: o.payment, refund: o.refund, history: o.history });
app.get("/api/orders/:id", (c) => {
  const o = orders.get(c.req.param("id"));
  return o ? c.json(orderView(o)) : c.json({ error: "not_found" }, 404);
});

// x402-style: no X-PAYMENT -> 402 with payment requirements; with X-PAYMENT -> verify on-chain.
app.post("/api/orders/:id/pay", async (c) => {
  const o = orders.get(c.req.param("id"));
  if (!o) return c.json({ error: "not_found" }, 404);
  if (o.rail !== "solana") return c.json({ error: "order uses TBC rail" }, 400);
  if (o.status === "paid") return c.json(orderView(o));
  const memo = `agent-passport|${o.order_id}|${o.cart_hash.slice(0, 16)}`;
  const lamports = lamportsForGel(o.quote.total);
  const requirements = {
    x402Version: 1,
    accepts: [{ scheme: "exact", network: "solana-devnet", asset: "SOL", payTo: solKey.publicKey.toBase58(), maxAmountRequired: String(lamports), resource: `/api/orders/${o.order_id}`, description: `Gudauri Gear order ${o.order_id} (${o.quote.total} GEL)`, extra: { memo, gel_total: o.quote.total } }],
  };
  const xp = c.req.header("x-payment");
  if (!xp) return c.json({ ...requirements, error: "X-PAYMENT header is required" }, 402);
  let sig: string;
  try {
    sig = JSON.parse(Buffer.from(xp, "base64").toString("utf8")).payload.signature;
  } catch {
    return c.json({ ...requirements, error: "malformed X-PAYMENT" }, 402);
  }
  const v = await verifyPayment(sig, { to: solKey.publicKey, minLamports: lamports, memoIncludes: [o.order_id, o.cart_hash.slice(0, 16)] });
  if (!v.ok) {
    await report("payment_verification_failed", `on-chain verification failed for ${o.order_id}: ${v.error}`, { order_id: o.order_id, signature: sig, error: v.error });
    return c.json({ ...requirements, error: v.error }, 402);
  }
  o.payment = { ref: sig, explorer_url: explorerTx(sig), detail: { lamports: v.lamports, slot: v.slot, memo: v.memo } };
  o.payer = v.payer;
  setStatus(o, "paid", "verified on Solana devnet");
  await report("payment_verified_onchain", `order ${o.order_id} paid on Solana devnet (${v.lamports} lamports)`, { order_id: o.order_id, signature: sig, explorer_url: o.payment.explorer_url });
  c.header("x-payment-response", Buffer.from(JSON.stringify({ success: true, transaction: sig, network: "solana-devnet" })).toString("base64"));
  return c.json(orderView(o));
});

// TBC callback: the bank tells us a payment changed; we never trust the callback body, we re-query the bank.
app.post("/api/tbc/callback", async (c) => {
  const { PaymentId } = await c.req.json<{ PaymentId: string }>();
  const r = await fetch(`${CONTROL_URL}/mock-tbc/v1/tpay/payments/${PaymentId}`);
  if (!r.ok) return c.json({ error: "unknown payment" }, 404);
  let pay = (await r.json()) as { payId: string; status: string; amount: { total: number }; merchantPaymentId: string; resultCode: string };
  const o = orders.get(pay.merchantPaymentId);
  if (!o) return c.json({ error: "unknown order" }, 404);
  if (pay.status === "WaitingConfirm") {
    if (pay.amount.total !== o.quote.total) {
      await report("payment_amount_mismatch", `TBC amount ${pay.amount.total} != order ${o.quote.total}`, { order_id: o.order_id });
      return c.json({ ok: false });
    }
    // pre-authorized: capture now that we confirmed stock and amount
    const cap = await fetch(`${CONTROL_URL}/mock-tbc/v1/tpay/payments/${PaymentId}/completion`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ amount: o.quote.total }) });
    pay = await cap.json();
  }
  if (pay.status === "Succeeded" && o.status === "awaiting_payment") {
    o.payment = { ref: pay.payId, detail: { resultCode: pay.resultCode } };
    setStatus(o, "paid", "TBC pre-auth captured");
    await report("payment_verified_tbc", `order ${o.order_id} paid via TBC (${pay.payId}), pre-auth captured`, { order_id: o.order_id, pay_id: pay.payId });
  } else if (pay.status === "Failed") {
    setStatus(o, "payment_failed", pay.resultCode);
    await report("payment_failed_tbc", `TBC declined order ${o.order_id}: ${pay.resultCode}`, { order_id: o.order_id, pay_id: pay.payId, result: pay.resultCode });
  }
  return c.json({ ok: true });
});

// Refund: requires a refund authorization signed by the issuer (control plane), tied to this order.
app.post("/api/orders/:id/refund", async (c) => {
  const o = orders.get(c.req.param("id"));
  if (!o) return c.json({ error: "not_found" }, 404);
  const { refund_authorization } = await c.req.json<{ refund_authorization: string }>();
  const v = verifyJws<{ typ: string; order_id: string; reason: string; exp: number }>(refund_authorization, await issuerJwks());
  if (!v.ok || v.payload.typ !== "refund_authorization" || v.payload.order_id !== o.order_id || v.payload.exp < Date.now() / 1000)
    return c.json({ error: "invalid_refund_authorization" }, 403);
  if (o.status === "refunded") return c.json(orderView(o));
  if (o.status !== "paid") return c.json({ error: `cannot refund order in status ${o.status}` }, 409);
  try {
    if (o.rail === "tbc") {
      const r = await fetch(`${CONTROL_URL}/mock-tbc/v1/tpay/payments/${o.payment!.ref}/cancel`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ amount: o.quote.total }) });
      const j = (await r.json()) as { status?: string; error?: string };
      if (!r.ok) throw new Error(j.error ?? "tbc cancel failed");
      o.refund = { ref: o.payment!.ref, reason: v.payload.reason };
    } else {
      const sig = await sendPayment(solKey, new PublicKey(o.payer!), lamportsForGel(o.quote.total), `agent-passport-refund|${o.order_id}`);
      o.refund = { ref: sig, explorer_url: explorerTx(sig), reason: v.payload.reason };
    }
  } catch (e) {
    const err = o.rail === "solana" ? classifySolanaError(e) : String((e as Error).message);
    await report("refund_failed", `refund failed for ${o.order_id}: ${err}`, { order_id: o.order_id });
    return c.json({ error: err }, 502);
  }
  setStatus(o, "refunded", v.payload.reason);
  await report("refund_completed", `order ${o.order_id} refunded (${o.rail})`, { order_id: o.order_id, refund: o.refund });
  return c.json(orderView(o));
});

serve({ fetch: app.fetch, port: PORT }, () => {
  console.log(`Gudauri Gear (mock merchant) on http://localhost:${PORT}  MCP: /mcp  Solana payTo: ${solKey.publicKey.toBase58()}`);
});
