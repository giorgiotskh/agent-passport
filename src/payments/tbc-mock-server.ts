// MOCK TBC E-Commerce (TPay) server, port 4002. It implements the SAME HTTP endpoints as the real API
// (see tbc-client.ts), so the merchant code path is identical in mock and live mode. Test data only.
// Also serves a mock hosted checkout page (the `approval_url`) with test cards, like TBC's real page.
import "dotenv/config";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { randomBytes } from "node:crypto";
import type { TbcStatus } from "./tbc-client.ts";
import { RESULT_CODES } from "./tbc-client.ts";
import { openJsonStore, serviceDbPath } from "../shared/json-store.ts";

const PORT = Number(process.env.MOCK_TBC_PORT ?? 4002);
const SELF = `http://localhost:${PORT}`;
const DEFAULT_CALLBACK = process.env.MOCK_TBC_DEFAULT_CALLBACK ?? `${process.env.MERCHANT_URL ?? "http://localhost:4001"}/api/tbc/callback`;
const TEST_LIMIT = Number(process.env.MOCK_TBC_TEST_LIMIT ?? 0); // real TBC test mode: 100 GEL. 0 = off.

/** Test cards. Saved-card recIds map to them (like cards saved earlier with saveCard=true). */
export const TEST_CARDS = {
  "4111111111111111": { mask: "411111******1111", result: "approved", label_en: "Visa, approves", label_ka: "Visa, დადასტურდება" },
  "5555555555554444": { mask: "555555******4444", result: "approved", label_en: "Mastercard, approves", label_ka: "Mastercard, დადასტურდება" },
  "4000000000000002": { mask: "400000******0002", result: "decline_not_sufficient_funds", label_en: "Visa, insufficient funds", label_ka: "Visa, არასაკმარისი თანხა" },
  "4000000000000069": { mask: "400000******0069", result: "decline_expired_card", label_en: "Visa, expired card", label_ka: "Visa, ვადაგასული ბარათი" },
} as const;
type CardNo = keyof typeof TEST_CARDS;
export const SAVED_CARDS: Record<string, CardNo> = {
  rec_demo_visa_ok: "4111111111111111",
  rec_demo_mc_ok: "5555555555554444",
  rec_demo_insufficient: "4000000000000002",
  rec_demo_expired: "4000000000000069",
};

type Pay = {
  payId: string; status: TbcStatus; currency: "GEL"; amount: number; confirmedAmount: number; returnedAmount: number; preAuth: boolean;
  merchantPaymentId?: string; callbackUrl: string; returnurl?: string; resultCode: string | null; transactionId: string | null;
  recurringCard: { recId: string; cardMask: string; expiryDate: string } | null; initiator: string; paymentMethod: number; description?: string;
  expiresAt: number; history: { at: string; status: TbcStatus; note?: string }[];
};
const payDb=openJsonStore(serviceDbPath("mock-tbc"),"mock_tbc_payments","pay_id");
const pays = new Map(payDb.all<Pay>().map(p=>[p.payId,p]));
export function recoverInterruptedAuthorization(p:Pay):boolean {
  if(p.status!=="Processing"||p.history.at(-1)?.note!=="authorization in progress")return false;
  // A process died after the mock recorded authorization intent. Do not authorize again;
  // resolve this attempt as uncertain for merchant reconciliation.
  p.resultCode="manual_review";setStatus(p,"Failed","interrupted authorization requires manual review");
  return true;
}
for (const p of pays.values()) recoverInterruptedAuthorization(p);
const tokens = new Set<string>();
const r2 = (n: number) => Math.round(n * 100) / 100;
const id = () => `tpay-${randomBytes(7).toString("hex")}`;

function setStatus(p: Pay, s: TbcStatus, note?: string) {
  p.status = s;
  p.history.push({ at: new Date().toISOString(), status: s, note });
  payDb.put(p.payId,p);
  console.log(`[mock-tbc] ${p.payId} → ${s}${note ? ` (${note})` : ""}`);
}
async function callback(p: Pay) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(p.callbackUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ PaymentId: p.payId }) });
      if (r.ok) return;
    } catch { /* retry */ }
    await new Promise((res) => setTimeout(res, 500));
  }
}
function authorize(p: Pay, card: CardNo) {
  setStatus(p, "Processing", "authorization in progress");
  setTimeout(() => {
    if(!pays.has(p.payId))return;
    const result = TEST_CARDS[card].result;
    p.resultCode = result;
    if (result === "approved") {
      p.transactionId = randomBytes(10).toString("base64");
      setStatus(p, p.preAuth ? "WaitingConfirm" : "Succeeded", p.preAuth ? "amount blocked, awaiting completion" : undefined);
      if (!p.preAuth) p.confirmedAmount = p.amount;
    } else setStatus(p, "Failed", result);
    void callback(p);
  }, 700);
}
const view = (p: Pay) => ({
  payId: p.payId, status: p.status, currency: p.currency, amount: p.amount, confirmedAmount: p.confirmedAmount, returnedAmount: p.returnedAmount,
  links: [{ uri: `${SELF}/v1/tpay/payments/${p.payId}`, method: "GET", rel: "self" }, ...(p.status === "Created" && !p.recurringCard ? [{ uri: `${SELF}/checkout/${p.payId}`, method: "REDIRECT", rel: "approval_url" }] : [])],
  transactionId: p.transactionId, recurringCard: p.recurringCard, paymentMethod: p.paymentMethod, preAuth: p.preAuth, initiator: p.initiator,
  resultCode: p.resultCode, httpStatusCode: 200, developerMessage: null, userMessage: null,
});
const problem = (status: number, title: string, detail: string, resultCode?: string) => ({ type: `${SELF}/errors/${status}`, title, status: String(status), detail, systemCode: `mock-tbc.${status}`, ...(resultCode ? { resultCode } : {}) });

const app = new Hono();
// auth middleware: apikey always, bearer token for everything but the token endpoint
app.use("/v1/*", async (c, next) => {
  if (!c.req.header("apikey")) return c.json(problem(401, "Invalid Api Key", "Please make sure api key is valid"), 401);
  if (!c.req.path.endsWith("/access-token") && !tokens.has((c.req.header("authorization") ?? "").replace(/^Bearer /, "")))
    return c.json(problem(401, "Unauthorized", "access token missing or invalid"), 401);
  await next();
});

app.post("/v1/tpay/access-token", async (c) => {
  const f = await c.req.parseBody();
  if (!f.client_id || !f.client_secret) return c.json(problem(400, "Bad Request", "client_id/client_secret required"), 400);
  const t = `mock.${randomBytes(16).toString("hex")}`;
  tokens.add(t);
  return c.json({ access_token: t, token_type: "Bearer", expires_in: 86400 });
});

app.post("/v1/tpay/payments", async (c) => {
  const b = await c.req.json<any>();
  if (!b?.amount?.total || !b?.returnurl) return c.json(problem(400, "Bad Request", "amount and returnurl are required"), 400);
  if (TEST_LIMIT && b.amount.total > TEST_LIMIT) return c.json(problem(400, "Bad Request", `test limit ${TEST_LIMIT} GEL exceeded`, "decline_general"), 400);
  const p: Pay = {
    payId: id(), status: "Created", currency: "GEL", amount: r2(b.amount.total), confirmedAmount: 0, returnedAmount: 0, preAuth: !!b.preAuth,
    merchantPaymentId: b.merchantPaymentId, callbackUrl: b.callbackUrl ?? DEFAULT_CALLBACK, returnurl: b.returnurl, resultCode: null, transactionId: null,
    recurringCard: null, initiator: "None", paymentMethod: 5, description: b.description, expiresAt: Date.now() + Number(b.expirationMinutes ?? 12) * 60_000, history: [],
  };
  setStatus(p, "Created", "web payment, waiting for the customer on the checkout page");
  pays.set(p.payId, p);
  payDb.put(p.payId,p);
  setTimeout(() => { if (p.status === "Created") { setStatus(p, "Expired"); void callback(p); } }, p.expiresAt - Date.now());
  return c.json(view(p));
});

app.post("/v1/tpay/payments/execution", async (c) => {
  const b = await c.req.json<any>();
  const card = SAVED_CARDS[b?.recId];
  if (!card) return c.json(problem(400, "Bad Request", "unknown recId", "decline_general"), 400);
  if (!b?.money?.amount) return c.json(problem(400, "Bad Request", "money is required"), 400);
  if (TEST_LIMIT && b.money.amount > TEST_LIMIT) return c.json(problem(400, "Bad Request", `test limit ${TEST_LIMIT} GEL exceeded`, "decline_general"), 400);
  const existing=[...pays.values()].find(p=>p.merchantPaymentId===b.merchantPaymentId && !!b.merchantPaymentId);
  if(existing)return c.json(view(existing));
  const p: Pay = {
    payId: id(), status: "Created", currency: "GEL", amount: r2(b.money.amount), confirmedAmount: 0, returnedAmount: 0, preAuth: !!b.preAuth,
    merchantPaymentId: b.merchantPaymentId, callbackUrl: DEFAULT_CALLBACK, resultCode: null, transactionId: null,
    recurringCard: { recId: b.recId, cardMask: TEST_CARDS[card].mask, expiryDate: "1229" }, initiator: b.initiator === "merchant" ? "Merchant" : "client", paymentMethod: 11,
    expiresAt: Date.now() + 12 * 60_000, history: [],
  };
  setStatus(p, "Created", `saved card ${TEST_CARDS[card].mask}`);
  pays.set(p.payId, p);
  payDb.put(p.payId,p);
  authorize(p, card);
  return c.json(view(p));
});

app.get("/v1/tpay/payments/:payId", (c) => {
  const p = pays.get(c.req.param("payId"));
  return p ? c.json(view(p)) : c.json(problem(404, "Not Found", "payment not found"), 404);
});

app.post("/v1/tpay/payments/:payId/completion", async (c) => {
  const p = pays.get(c.req.param("payId"));
  if (!p) return c.json(problem(404, "Not Found", "payment not found"), 404);
  const { amount } = await c.req.json<{ amount?: number }>().catch(() => ({ amount: undefined }));
  if (p.status !== "WaitingConfirm") return c.json(problem(400, "Bad Request", `cannot complete in status ${p.status}`, "decline_general"), 400);
  const amt = r2(amount ?? p.amount);
  if (amt > p.amount) return c.json(problem(400, "Bad Request", "amount exceeds transaction amount", "decline_general"), 400);
  p.confirmedAmount = amt;
  if (amt < p.amount) p.returnedAmount = r2(p.amount - amt); // difference automatically returned (per docs)
  setStatus(p, "Succeeded", `pre-authorization completed for ${amt} GEL`);
  return c.json(view(p));
});

app.post("/v1/tpay/payments/:payId/cancel", async (c) => {
  const p = pays.get(c.req.param("payId"));
  if (!p) return c.json(problem(404, "Not Found", "payment not found"), 404);
  const { amount } = await c.req.json<{ amount?: number }>().catch(() => ({ amount: undefined }));
  if (p.status === "WaitingConfirm") {
    setStatus(p, "Returned", "pre-authorization released");
    return c.json(view(p));
  }
  if (p.status !== "Succeeded" && p.status !== "PartialReturned") return c.json(problem(400, "Bad Request", `cannot cancel in status ${p.status}`, "decline_general"), 400);
  const refundable = r2(p.confirmedAmount - p.returnedAmount);
  const amt = r2(amount ?? refundable);
  if (amt > refundable) return c.json(problem(400, "Bad Request", "amount exceeds refundable amount", "decline_general"), 400);
  p.returnedAmount = r2(p.returnedAmount + amt);
  setStatus(p, p.returnedAmount >= p.confirmedAmount ? "Returned" : "PartialReturned", `returned ${amt} GEL`);
  return c.json(view(p));
});

// ---- mock hosted checkout page (approval_url) ----
const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
app.get("/checkout/:payId", (c) => {
  const p = pays.get(c.req.param("payId"));
  if (!p) return c.text("payment not found", 404);
  if(p.status==="Created"&&p.expiresAt<=Date.now())setStatus(p,"Expired","checkout expired during service restart");
  const cards = (Object.keys(TEST_CARDS) as CardNo[])
    .map((k) => `<button name="card" value="${k}"><b>${TEST_CARDS[k].mask}</b><span>${TEST_CARDS[k].label_ka} · ${TEST_CARDS[k].label_en}</span></button>`).join("");
  return c.html(`<!doctype html><html lang="ka"><head><meta charset="utf-8"><title>TBC Checkout (MOCK)</title><style>
  body{font-family:system-ui,sans-serif;background:#eef3f8;margin:0;display:grid;place-items:center;min-height:100vh}
  .box{background:#fff;border-radius:16px;padding:28px;width:380px;box-shadow:0 10px 30px #0002}
  .mock{background:#fde68a;color:#78350f;font-size:12px;padding:6px 10px;border-radius:8px;margin-bottom:14px}
  h1{font-size:18px;margin:0 0 4px}.amt{font-size:32px;font-weight:700;margin:10px 0 18px;color:#00a3e0}
  button{display:flex;flex-direction:column;gap:2px;width:100%;text-align:left;padding:12px;margin:6px 0;border:1px solid #d0d7e2;border-radius:10px;background:#f8fafc;cursor:pointer}
  button:hover{border-color:#00a3e0}span{font-size:12px;color:#556}</style></head><body><form class="box" method="post" action="/checkout/${esc(p.payId)}">
  <div class="mock">MOCK TBC checkout · სატესტო გვერდი, ნამდვილი ბარათი არ გამოიყენება</div>
  <h1>TBC E-Commerce</h1><div>${esc(p.description ?? p.merchantPaymentId ?? p.payId)}</div><div class="amt">${p.amount.toFixed(2)} ₾</div>
  <div>აირჩიეთ სატესტო ბარათი · Choose a test card</div>${p.status === "Created" ? cards : `<p>Status: ${esc(p.status)}</p>`}</form></body></html>`);
});
app.post("/checkout/:payId", async (c) => {
  const p = pays.get(c.req.param("payId"));
  const card = String((await c.req.parseBody()).card) as CardNo;
  if (!p || p.status !== "Created" || !TEST_CARDS[card]) return c.text("invalid", 400);
  authorize(p, card);
  return c.html(`<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="2;url=${esc(p.returnurl ?? "/")}"><body style="font-family:system-ui;padding:40px">გადახდა მუშავდება… Processing… (${esc(TEST_CARDS[card].mask)})</body>`);
});
app.get("/", (c) => c.json({ service: "MOCK TBC E-Commerce (TPay) API", endpoints: ["/v1/tpay/access-token", "/v1/tpay/payments", "/v1/tpay/payments/execution", "/v1/tpay/payments/{payId}", "/v1/tpay/payments/{payId}/completion", "/v1/tpay/payments/{payId}/cancel"], saved_cards: Object.fromEntries(Object.entries(SAVED_CARDS).map(([k, v]) => [k, TEST_CARDS[v].label_en])), result_codes: Object.keys(RESULT_CODES) }));

serve({ fetch: app.fetch, port: PORT, hostname: process.env.MOCK_TBC_HOST ?? "127.0.0.1" }, () => console.log(`MOCK TBC TPay API on ${SELF} (test data only)`));
