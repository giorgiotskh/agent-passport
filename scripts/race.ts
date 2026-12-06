// Concurrency check: two simultaneous 89 GEL payments (different quotes) race a 150 GEL budget. Only ONE may be paid.
// Needs `npm run dev` running.   npm run race
import "dotenv/config";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { signedFetch } from "../src/shared/httpsig.ts";
import { agentIdentity, registerAgent } from "../src/agent/agent.ts";
import { CONTROL_URL, MERCHANT_URL } from "../src/shared/types.ts";

const { key, agentId } = agentIdentity();
await registerAgent();
const post = async (path: string, body: unknown) => (await (await fetch(`${CONTROL_URL}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json()) as any;
const m = await post("/api/mandates", { agent_id: agentId, principal: "race-test", budget_total: 150, approval_threshold: 150, per_purchase_cap: 150, categories: ["ski"], rail: "tbc", tbc_rec_id: "rec_demo_visa_ok", intent: { product_type: "goggles", preference: "cheapest" }, expires_in_hours: 1, max_purchases: 5 });
const f = signedFetch({ passport: () => m.passport, keyid: key.kid, secretKey: key.secretKey, agentId });
const conn = async (u: string) => { const c = new Client({ name: "race", version: "1" }); await c.connect(new StreamableHTTPClientTransport(new URL(u), { fetch: f as any })); return c; };
const shop = await conn(`${MERCHANT_URL}/mcp`), ctl = await conn(`${CONTROL_URL}/mcp`);
const call = async (c: Client, name: string, args: any) => JSON.parse(((await c.callTool({ name, arguments: args })) as any).content[0].text);
const quotes = await Promise.all([1, 2].map(() => call(shop, "create_quote", { items: [{ product_id: "gg-001", qty: 1 }] })));
const results = await Promise.all(quotes.map((q) => call(ctl, "request_payment", { quote_jws: q.quote_jws, justification: "race test", rail: "tbc" })));
await new Promise((r) => setTimeout(r, 6000));
const state = (await (await fetch(`${CONTROL_URL}/api/state`)).json()) as any;
const mm = state.mandates.find((x: any) => x.mandate_id === m.mandate.mandate_id);
const paid = state.payments.filter((p: any) => p.mandate_id === m.mandate.mandate_id && p.status === "paid");
const total = paid.reduce((s: number, p: any) => s + p.total, 0);
console.log(`gate decisions: ${results.map((r: any) => r.gate_decision + "/" + r.status).join(", ")} · paid ${paid.length} (${total} GEL) · budget 150 · mandate.spent ${mm.spent}`);
if (total > 150) { console.log("❌ RACE: budget exceeded"); process.exit(1); }
console.log("✔ budget respected"); process.exit(0);
