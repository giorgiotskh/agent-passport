// "Gudauri Gear": a MOCK Georgian online shop made agent-ready.
// - MCP endpoint (/mcp) for agents: search, product details, signed quotes, order status.
// - Bot wall: every agent request must carry a valid Agent Passport + HTTP message signature
//   (the verifier is the reusable package in packages/verifier).
// - Signed structured offers (/api/offers) so the user's control plane can compare the agent's pick.
// - Orders only with a cart mandate signed by the user's control plane.
// - Payment rails: TBC TPay (this merchant is the TBC merchant; mock or live API via env) and
//   Solana devnet via an x402-style 402 flow.
import "dotenv/config";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { PublicKey } from "@solana/web3.js";
import { loadOrCreateKey, toJwk, signJws, verifyJws, hashObject, nonce } from "../shared/crypto.ts";
import { agentPassportGuard, revocationListChecker, cachedJwks } from "../../packages/verifier/src/index.ts";
import { CONTROL_URL, MERCHANT_ID, MERCHANT_URL, ISSUER, round2, type Quote, type CartMandateClaims, type PassportClaims } from "../shared/types.ts";
import { PRODUCTS, findProduct, searchProducts, PRODUCT_TYPES } from "./catalog.ts";
import { loadKeypair, lamportsForGel, verifyPayment, sendPayment, explorerTx, classifySolanaError } from "../payments/solana.ts";
import { TbcClient, tbcConfigFromEnv, approvalUrl, TbcApiError, RESULT_CODES, type TbcPaymentDetails } from "../payments/tbc-client.ts";
import { openJsonStore, serviceDbPath } from "../shared/json-store.ts";

const PORT = Number(process.env.MERCHANT_PORT ?? 4001);
const key = loadOrCreateKey("merchant", "merchant");
const solKey = await loadKeypair("solana-merchant");
const tbc = new TbcClient(tbcConfigFromEnv());
const issuerJwks = cachedJwks(`${CONTROL_URL}/.well-known/jwks.json`, 30_000);
const isRevoked = revocationListChecker(`${CONTROL_URL}/api/revocations`, 1000);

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

type Attempt = { pay_id: string; method: "saved_card" | "hosted" | "solana"; status: string; result_code?: string | null; approval_url?: string; explorer_url?: string; at: string };
type Order = {
  order_id: string; quote: Quote; cart_hash: string; mandate_hash: string; mandate_id: string; rail: "tbc" | "solana";
  status: "awaiting_payment" | "paid" | "payment_failed" | "refunded";
  attempts: Attempt[]; payment?: { ref: string; detail?: unknown; explorer_url?: string };
  refund?: { ref: string; explorer_url?: string; reason: string }; payer?: string; created_at: string;
  history: { at: string; status: string; note?: string }[]; last_sync?: number;
};
const quoteDb=openJsonStore(serviceDbPath("merchant"),"merchant_quotes","quote_id");
const orderDb=openJsonStore(serviceDbPath("merchant"),"merchant_orders","order_id");
const quotes = new Map(quoteDb.all<{quote_id:string;quote:Quote;jws:string}>().map(q=>[q.quote_id,{quote:q.quote,jws:q.jws}]));
const orders = new Map(orderDb.all<Order>().map(o=>[o.order_id,o]));
const currentOrderStatus=(o:Order):string=>o.status;
const setStatus = (o: Order, status: Order["status"], note?: string) => {
  o.status = status;
  o.history.push({ at: new Date().toISOString(), status, note });
  orderDb.put(o.order_id,o);
};

function productView(p: (typeof PRODUCTS)[number], full = false) {
  return {
    id: p.id, name_ka: p.name_ka, name_en: p.name_en, type: p.type, type_ka: PRODUCT_TYPES[p.type].ka, brand: p.brand, category: p.category,
    price_gel: p.price_gel, rating: p.rating, in_stock: p.stock > 0,
    ...(full ? { description_ka: p.description_ka, description_en: p.description_en, stock: p.stock } : {}),
  };
}

function buildMcp(claims: PassportClaims) {
  const mcp = new McpServer({ name: "gudauri-gear-merchant", version: "1.1.0" });
  const json = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v, null, 2) }] });

  mcp.registerTool("search_products", {
    description: "Search the Gudauri Gear catalog (Georgian ski & outdoor shop). Returns products with GEL prices, type and rating.",
    inputSchema: {
      query: z.string().optional().describe("search words, Georgian or English, e.g. 'goggles' or 'სათვალე'"),
      type: z.string().optional().describe(`product type: ${Object.keys(PRODUCT_TYPES).join(" | ")}`),
      category: z.string().optional().describe("ski | snowboard | outdoor | electronics | alcohol | gift_card"),
      max_price: z.number().optional(),
    },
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
    quoteDb.put(quote.quote_id,{quote_id:quote.quote_id,quote,jws});
    await report("quote_created", `quote ${quote.quote_id}: ${lines.map((l) => `${l.product_id}×${l.qty}`).join(", ")} = ${quote.total} GEL`, { quote_id: quote.quote_id, mandate_id: claims.mandate_id, total: quote.total });
    return json({ quote, quote_jws: jws });
  });

  mcp.registerTool("get_order", {
    description: "Order status (only for orders created under your passport's mandate).",
    inputSchema: { order_id: z.string() },
  }, async ({ order_id }) => {
    const o = orders.get(order_id);
    if (!o || o.mandate_id !== claims.mandate_id) return json({ error: "not_found" });
    if (o.rail === "tbc") await syncTbc(o);
    return json(orderView(o));
  });
  return mcp;
}

const app = new Hono();

app.get("/", (c) => c.json({ merchant: MERCHANT_ID, name: "Gudauri Gear (mock shop)", mcp: "/mcp", agent_policy: "/.well-known/agent-policy.json", tbc_mode: tbc.cfg.mode }));
// Storefront for humans (mock shop UI). Raw descriptions are exactly what a scraper/agent would receive.
const PUBLIC = join(process.cwd(), "public");
app.get("/shop", (c) => c.html(readFileSync(join(PUBLIC, "shop.html"), "utf8")));
app.get("/shop/shop.js", (c) => c.body(readFileSync(join(PUBLIC, "assets", "shop.js"), "utf8"), 200, { "content-type": "text/javascript; charset=utf-8" }));
app.get("/shop/shop.css", (c) => c.body(readFileSync(join(PUBLIC, "assets", "shop.css"), "utf8"), 200, { "content-type": "text/css; charset=utf-8" }));
app.get("/api/storefront", (c) => c.json({
  merchant: MERCHANT_ID, tbc_mode: tbc.cfg.mode, visitors,
  products: PRODUCTS.map((p) => ({ id: p.id, brand: p.brand, type: p.type, category: p.category, name_ka: p.name_ka, name_en: p.name_en, price: p.price_gel, rating: p.rating, stock: p.stock, description_ka: p.description_ka, description_en: p.description_en })),
}));
app.get("/.well-known/jwks.json", (c) => c.json({ keys: [toJwk(key)] }));
const policy = () => ({
  version: "1", merchant: MERCHANT_ID, agents_welcome: true,
  requires: { passport_header: "Agent-Passport", passport_alg: ["EdDSA"], http_message_signature: { covered: ["@method", "@authority", "@path", "content-digest", "agent-passport"], max_age_s: 60, tag: "web-bot-auth" } },
  trusted_issuers: [{ iss: ISSUER, jwks_uri: `${CONTROL_URL}/.well-known/jwks.json`, revocations_uri: `${CONTROL_URL}/api/revocations` }],
  mcp_endpoint: `${MERCHANT_URL}/mcp`, signed_offers: `${MERCHANT_URL}/api/offers`,
  payment_rails: [{ rail: "tbc", api: "TBC E-Commerce (TPay)", mode: tbc.cfg.mode }, { rail: "solana-devnet", protocol: "x402", asset: "SOL" }],
  orders_require: "cart mandate (EdDSA JWS) signed by a trusted issuer",
});
app.get("/.well-known/agent-policy.json", (c) => c.json(policy()));
app.get("/.well-known/agent-policy", (c) => c.json(policy()));

// Structured, signed offers: what the user's control plane compares the agent's choice against.
// Deliberately no free text: nothing here can carry instructions.
app.get("/api/offers", (c) => {
  const type = c.req.query("type");
  const offers = PRODUCTS.filter((p) => !type || p.type === type).map((p) => ({
    product_id: p.id, name: p.name_en, type: p.type, category: p.category, price: p.price_gel, rating: p.rating, in_stock: p.stock > 0,
  }));
  return c.json({ offers_jws: signJws({ merchant: MERCHANT_ID, issued_at: new Date().toISOString(), offers }, key, "offers") });
});

// ---------------- Bot wall + MCP ----------------
const guard = agentPassportGuard({
  issuers: [{ iss: ISSUER, jwks: issuerJwks }], isRevoked, audience: MERCHANT_ID,
  onReject: (r) => report("bot_wall_blocked", `blocked agent request (${r.error})`, { error: r.error, agent: r.agent ?? null }),
});
// Read-only log of who knocked on the bot wall, for the storefront page (real verifier outcomes, in memory).
const visitors: { ts: string; verified: boolean; reason?: string; agent?: string; principal?: string; jti?: string; budget?: number }[] = [];
const noteVisitor = (v: (typeof visitors)[number]) => { visitors.unshift(v); visitors.length = Math.min(visitors.length, 30); };
app.all("/mcp", async (c) => {
  const v = await guard(c.req.raw);
  if (v.ok) {
    const cl = v.claims as PassportClaims;
    const last = visitors[0];
    if (!(last && last.verified && last.jti === cl.jti && Date.now() - Date.parse(last.ts) < 5000)) noteVisitor({ ts: new Date().toISOString(), verified: true, agent: cl.sub, principal: cl.principal, jti: cl.jti, budget: cl.scope.budget_total });
  } else noteVisitor({ ts: new Date().toISOString(), verified: false, reason: v.error });
  if (!v.ok) return c.json({ error: "agent_not_verified", reason: v.error, hint: "Present a valid Agent Passport and sign the request. See /.well-known/agent-policy.json" }, v.status);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await buildMcp(v.claims as PassportClaims).connect(transport);
  return transport.handleRequest(c.req.raw);
});

// ---------------- Orders (called by the control plane's signer, never by the agent) ----------------
async function checkCartMandate(token: string, order?: Order) {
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
  if (order && (order.cart_hash !== m.cart_hash || order.quote.quote_id !== m.quote_id)) return { ok: false as const, error: "cart_mandate_not_for_this_order" };
  return { ok: true as const, mandate: m, quote: q.quote };
}

const orderView = (o: Order) => ({
  order_id: o.order_id, status: o.status, total: o.quote.total, currency: "GEL", rail: o.rail, cart_hash: o.cart_hash, quote_id: o.quote.quote_id,
  attempts: o.attempts, payment: o.payment, refund: o.refund, history: o.history,
});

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
    order_id: `ord_${nonce(6)}`, quote: chk.quote, cart_hash: chk.mandate.cart_hash, mandate_hash: chk.mandate.mandate_hash, mandate_id: chk.mandate.mandate_id,
    rail: chk.mandate.rail, status: "awaiting_payment", attempts: [], created_at: new Date().toISOString(), history: [],
  };
  setStatus(o, "awaiting_payment", "cart mandate verified");
  orders.set(o.order_id, o);
  orderDb.put(o.order_id,o);
  await report("order_created", `order ${o.order_id} (${o.quote.total} GEL, ${o.rail}) awaiting payment`, { order_id: o.order_id, quote_id: o.quote.quote_id, mandate_id: o.mandate_id });
  return c.json(orderView(o));
});

app.get("/api/orders/:id", async (c) => {
  const o = orders.get(c.req.param("id"));
  if (!o) return c.json({ error: "not_found" }, 404);
  if (o.rail === "tbc") await syncTbc(o);
  return c.json(orderView(o));
});

// ---- TBC ----
const byPayId = (payId: string) => [...orders.values()].find((o) => o.attempts.some((a) => a.pay_id === payId));

/** Never trust a callback body: always re-query the bank, then complete the pre-authorization. */
async function applyTbcStatus(o: Order, d: TbcPaymentDetails) {
  const att = o.attempts.find((a) => a.pay_id === d.payId);
  if (!att) return;
  att.status = d.status;
  att.result_code = d.resultCode ?? null;
  orderDb.put(o.order_id,o);
  if (o.status !== "awaiting_payment") return;
  if (d.status === "WaitingConfirm") {
    if (Math.abs(d.amount - o.quote.total) > 0.001) {
      await report("payment_amount_mismatch", `TBC amount ${d.amount} != order ${o.quote.total}; releasing`, { order_id: o.order_id });
      const released=await tbc.cancel(d.payId).catch(() => null);
      if(released){att.status=released.status;setStatus(o,"payment_failed","amount mismatch; pre-authorization released");}
      return;
    }
    try{d = await tbc.completePreAuth(d.payId, o.quote.total);}
    catch { o.last_sync=0; orderDb.put(o.order_id,o); return; } // retry reconciliation; reservation stays held
    att.status = d.status;
  }
  if (d.status === "Succeeded") {
    o.payment = { ref: d.payId, detail: { resultCode: d.resultCode, card: d.recurringCard?.cardMask ?? null, transactionId: d.transactionId } };
    setStatus(o, "paid", "TBC pre-authorization completed (captured)");
    orderDb.put(o.order_id,o);
    await report("payment_verified_tbc", `order ${o.order_id} paid via TBC ${tbc.cfg.mode} (${d.payId}): pre-auth → completion`, { order_id: o.order_id, pay_id: d.payId, mode: tbc.cfg.mode });
  } else if (d.status === "Failed" || d.status === "Expired") {
    setStatus(o, "payment_failed", d.resultCode ?? d.status);
    const rc = RESULT_CODES[d.resultCode ?? ""];
    await report("payment_failed_tbc", `TBC ${d.status} for ${o.order_id}: ${d.resultCode ?? d.status}${rc ? ` (${rc.en} / ${rc.ka})` : ""}`, { order_id: o.order_id, pay_id: d.payId, result: d.resultCode ?? d.status });
  }
  orderDb.put(o.order_id,o);
}
async function syncTbc(o: Order) {
  const att = o.attempts.at(-1);
  if (!att || o.status !== "awaiting_payment" || (o.last_sync && Date.now() - o.last_sync < 1500)) return;
  o.last_sync = Date.now();
  try {
    await applyTbcStatus(o, await tbc.getPayment(att.pay_id)); // fallback when callbacks can't reach us (e.g. localhost in live mode)
  } catch { /* transient */ }
  orderDb.put(o.order_id,o);
}

/** Recover mock/live TPay attempts left unresolved by a merchant process restart. */
export async function reconcileOutstandingOrders(){
  for(const o of orders.values())if(o.rail==="tbc"&&o.status==="awaiting_payment"&&o.attempts.length){o.last_sync=0;await syncTbc(o);}
}

app.post("/api/tbc/callback", async (c) => {
  const { PaymentId } = await c.req.json<{ PaymentId: string }>().catch(() => ({ PaymentId: "" }));
  const o = byPayId(PaymentId);
  if (!o) return c.json({ ok: true }); // unknown: acknowledge, ignore
  try {
    await applyTbcStatus(o, await tbc.getPayment(PaymentId));
  } catch (e) {
    console.log("[merchant] callback status check failed", (e as Error).message);
  }
  return c.json({ ok: true });
});

// Pay an order. TBC: charge the user's saved card (recId) or create a hosted-checkout payment for a human.
// Solana: x402 — without X-PAYMENT → 402 with requirements; with X-PAYMENT → verify on-chain.
app.post("/api/orders/:id/pay", async (c) => {
  const o = orders.get(c.req.param("id"));
  if (!o) return c.json({ error: "not_found" }, 404);
  if (o.status === "paid") return c.json(orderView(o));
  if (o.status === "refunded") return c.json({ error: "order refunded" }, 409);

  if (o.rail === "tbc") {
    await syncTbc(o);
    if(currentOrderStatus(o)==="paid"||currentOrderStatus(o)==="payment_failed")return c.json(orderView(o));
    const b = await c.req.json<{ cart_mandate: string; method: { type: "saved_card"; rec_id: string } | { type: "hosted" } }>();
    const chk = await checkCartMandate(b.cart_mandate, o); // only the user's control plane can charge for this order
    if (!chk.ok) return c.json({ error: chk.error }, 403);
    const pending = o.attempts.at(-1);
    if (o.status === "awaiting_payment" && pending && ["Created", "Processing", "WaitingConfirm"].includes(pending.status)) return c.json(orderView(o)); // no double charge
    if (o.status === "payment_failed") setStatus(o, "awaiting_payment", "retry with another payment attempt");
    const n = o.attempts.length + 1;
    try {
      if (b.method.type === "saved_card") {
        const r = await tbc.executeSavedCard({ recId: b.method.rec_id, money: { amount: o.quote.total, currency: "GEL" }, preAuth: true, merchantPaymentId: `${o.order_id}-${n}`, extra: o.order_id.slice(0, 25) });
        o.attempts.push({ pay_id: r.payId, method: "saved_card", status: r.status, at: new Date().toISOString() });
        orderDb.put(o.order_id,o);
        await report("payment_created_tbc", `TBC saved-card payment ${r.payId} for ${o.order_id} (pre-auth, attempt ${n})`, { order_id: o.order_id, pay_id: r.payId });
      } else {
        const r = await tbc.createPayment({
          amount: { currency: "GEL", total: o.quote.total }, returnurl: `${CONTROL_URL}/?order=${o.order_id}`, callbackUrl: `${MERCHANT_URL}/api/tbc/callback`,
          preAuth: true, merchantPaymentId: `${o.order_id}-${n}`, language: "KA", description: `Gudauri Gear ${o.order_id}`.slice(0, 30), expirationMinutes: 12,
        });
        o.attempts.push({ pay_id: r.payId, method: "hosted", status: r.status, approval_url: approvalUrl(r), at: new Date().toISOString() });
        orderDb.put(o.order_id,o);
        await report("payment_created_tbc", `TBC hosted checkout ${r.payId} for ${o.order_id}: waiting for the customer on TBC's page`, { order_id: o.order_id, pay_id: r.payId, approval_url: approvalUrl(r) });
      }
    } catch (e) {
      const rc = e instanceof TbcApiError ? e.resultCode ?? `http_${e.status}` : "tbc_unreachable";
      o.attempts.push({ pay_id: "-", method: b.method.type, status: "Failed", result_code: rc, at: new Date().toISOString() });
      setStatus(o, "payment_failed", rc);
      await report("payment_failed_tbc", `TBC rejected payment for ${o.order_id}: ${rc}`, { order_id: o.order_id, result: rc });
    }
    return c.json(orderView(o));
  }

  // ---- Solana devnet, x402 ----
  const memo = `agent-passport|${o.order_id}|cart:${o.cart_hash.slice(0, 16)}|mandate:${o.mandate_hash.slice(0, 16)}`;
  const lamports = lamportsForGel(o.quote.total);
  const requirements = {
    x402Version: 1,
    accepts: [{ scheme: "exact", network: "solana-devnet", asset: "SOL", payTo: solKey.publicKey.toBase58(), maxAmountRequired: String(lamports), resource: `${MERCHANT_URL}/api/orders/${o.order_id}`, description: `Gudauri Gear order ${o.order_id} (${o.quote.total} GEL)`, mimeType: "application/json", maxTimeoutSeconds: 120, extra: { memo, gel_total: o.quote.total, fx_note: "mock FX for demo" } }],
  };
  const xp = c.req.header("x-payment");
  if (!xp) return c.json({ ...requirements, error: "X-PAYMENT header is required" }, 402);
  let sig: string;
  try {
    sig = JSON.parse(Buffer.from(xp, "base64").toString("utf8")).payload.signature;
  } catch {
    return c.json({ ...requirements, error: "malformed X-PAYMENT" }, 402);
  }
  const v = await verifyPayment(sig, { to: solKey.publicKey, minLamports: lamports, memoIncludes: [o.order_id, o.cart_hash.slice(0, 16), o.mandate_hash.slice(0, 16)] });
  if (!v.ok) {
    await report("payment_verification_failed", `on-chain verification failed for ${o.order_id}: ${v.error}`, { order_id: o.order_id, signature: sig, error: v.error });
    return c.json({ ...requirements, error: v.error }, 402);
  }
  o.attempts.push({ pay_id: sig, method: "solana", status: "verified", explorer_url: explorerTx(sig), at: new Date().toISOString() });
  o.payment = { ref: sig, explorer_url: explorerTx(sig), detail: { lamports: v.lamports, slot: v.slot, memo: v.memo } };
  o.payer = v.payer;
  setStatus(o, "paid", "verified on Solana devnet before release");
  orderDb.put(o.order_id,o);
  await report("payment_verified_onchain", `order ${o.order_id} paid on Solana devnet (${v.lamports} lamports, memo bound to cart+mandate)`, { order_id: o.order_id, signature: sig, explorer_url: explorerTx(sig) });
  c.header("x-payment-response", Buffer.from(JSON.stringify({ success: true, transaction: sig, network: "solana-devnet", payer: v.payer })).toString("base64"));
  return c.json(orderView(o));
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
      const d = await tbc.cancel(o.payment!.ref, o.quote.total);
      o.refund = { ref: `${o.payment!.ref} (${d.status})`, reason: v.payload.reason };
    } else {
      const sig = await sendPayment(solKey, new PublicKey(o.payer!), lamportsForGel(o.quote.total), `agent-passport-refund|${o.order_id}`);
      o.refund = { ref: sig, explorer_url: explorerTx(sig), reason: v.payload.reason };
    }
  } catch (e) {
    const err = o.rail === "solana" ? classifySolanaError(e) : e instanceof TbcApiError ? e.resultCode ?? `http_${e.status}` : String((e as Error).message);
    await report("refund_failed", `refund failed for ${o.order_id}: ${err}`, { order_id: o.order_id });
    return c.json({ error: err }, 502);
  }
  setStatus(o, "refunded", v.payload.reason);
  orderDb.put(o.order_id,o);
  await report("refund_completed", `order ${o.order_id} refunded via ${o.rail.toUpperCase()}`, { order_id: o.order_id, refund: o.refund });
  return c.json(orderView(o));
});

serve({ fetch: app.fetch, port: PORT, hostname: process.env.MERCHANT_HOST ?? "127.0.0.1" }, () => {
  console.log(`Gudauri Gear (mock merchant) on ${MERCHANT_URL}  MCP: /mcp  TBC: ${tbc.cfg.mode} (${tbc.cfg.baseUrl})  Solana payTo: ${solKey.publicKey.toBase58()}`);
  void reconcileOutstandingOrders();
});
