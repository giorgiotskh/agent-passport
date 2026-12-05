// Deterministic end-to-end check without the LLM: passport → signed MCP → quote → gate → payment → refund.
import "dotenv/config";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { signedFetch } from "../src/shared/httpsig.ts";
import { agentIdentity, registerAgent } from "../src/agent/agent.ts";
import { CONTROL_URL, MERCHANT_URL } from "../src/shared/types.ts";

const rail = (process.argv[2] ?? "tbc") as "tbc" | "solana";
const card = process.argv[3] ?? "rec_demo_visa_ok";
const product = process.argv[4] ?? "gg-001";
const { key, agentId } = agentIdentity();
await registerAgent();
const mk = await (await fetch(`${CONTROL_URL}/api/mandates`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ agent_id: agentId, budget_total: 150, approval_threshold: 100, categories: ["ski", "outdoor"], rail, ...(card.startsWith("rec_") ? { tbc_rec_id: card } : card === "hosted" ? { tbc_rec_id: null } : { test_card: card }) }) })).json() as any;
const passport = mk.passport;
const f = signedFetch({ passport: () => passport, keyid: key.kid, secretKey: key.secretKey, agentId });
const conn = async (u: string) => { const c = new Client({ name: "smoke", version: "1" }); await c.connect(new StreamableHTTPClientTransport(new URL(u), { fetch: f as any })); return c; };
const merchant = await conn(`${MERCHANT_URL}/mcp`), control = await conn(`${CONTROL_URL}/mcp`);
const call = async (c: Client, name: string, args: any) => JSON.parse(((await c.callTool({ name, arguments: args })) as any).content[0].text);
console.log("search:", (await call(merchant, "search_products", { query: "goggles" })).results.map((p: any) => `${p.id} ${p.price_gel}`).join(" | "));
const q = await call(merchant, "create_quote", { items: [{ product_id: product, qty: 1 }] });
console.log("quote:", q.quote.quote_id, q.quote.total);
let r = await call(control, "request_payment", { quote_jws: q.quote_jws, justification: "საუკეთესო ფასი/ხარისხი", rail });
console.log("request_payment:", r.status, r.reasons, r.payment);
if (r.status === "pending_human") {
  await fetch(`${CONTROL_URL}/api/payments/${r.payment_request_id}/decision`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ decision: "approve" }) });
  for (let i = 0; i < 30 && !["paid", "failed", "denied"].includes(r.status); i++) { await new Promise((x) => setTimeout(x, 1000)); r = await call(control, "get_payment_status", { payment_request_id: r.payment_request_id }); }
  console.log("after human approve:", r.status, r.payment);
}
if (r.status === "failed" && process.argv.includes("--recover")) {
  console.log("recovery: user switches the saved card, agent retries the same signed quote");
  await fetch(`${CONTROL_URL}/api/mandates/${mk.mandate.mandate_id}/payment-method`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tbc_rec_id: "rec_demo_visa_ok" }) });
  r = await call(control, "request_payment", { quote_jws: q.quote_jws, justification: "retry after card change", rail });
  for (let i = 0; i < 30 && !["paid", "failed", "denied"].includes(r.status); i++) { await new Promise((x) => setTimeout(x, 1000)); r = await call(control, "get_payment_status", { payment_request_id: r.payment_request_id }); }
  console.log("after retry:", r.status, `attempts=${r.attempts}`, r.payment);
}
if (r.status === "paid") console.log(`✅ PAID ${r.total} GEL via ${r.rail} · order ${r.order_id} · ref ${r.payment?.ref}${r.payment?.explorer_url ? ` · ${r.payment.explorer_url}` : ""}`);
if (r.status === "paid" && process.argv.includes("--refund")) console.log("refund:", await call(control, "request_refund", { order_id: r.order_id, reason: "lens arrived scratched" }));
process.exit(0);
