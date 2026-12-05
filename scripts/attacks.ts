// Red-team suite: runs real attacks against the running system and shows each one being blocked.
// npm run attacks   (needs: npm run dev)
import "dotenv/config";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { signedFetch, signRequest } from "../src/shared/httpsig.ts";
import { newKeyPair, b64u } from "../src/shared/crypto.ts";
import { agentIdentity, registerAgent } from "../src/agent/agent.ts";
import { CONTROL_URL, MERCHANT_URL } from "../src/shared/types.ts";

const results: { attack: string; blocked: boolean; detail: string }[] = [];
const record = (attack: string, blocked: boolean, detail: string) => {
  results.push({ attack, blocked, detail });
  console.log(`${blocked ? "🛡️  BLOCKED" : "❌ NOT BLOCKED"}  ${attack}\n            ${detail}`);
};
const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) });
const LIST = { jsonrpc: "2.0", id: 1, method: "tools/list" };

const { key, agentId } = agentIdentity();
await registerAgent();
const mk = (await (await post(`${CONTROL_URL}/api/mandates`, { agent_id: agentId, principal: "Nino (red-team run)", budget_total: 150, approval_threshold: 100, categories: ["ski"], rail: "tbc" })).json()) as any;
const passport: string = mk.passport;
const sf = signedFetch({ passport: () => passport, keyid: key.kid, secretKey: key.secretKey, agentId });

// 1. Scraper / unverified bot
{
  const r = await post(`${MERCHANT_URL}/mcp`, LIST);
  record("Unverified bot hits the merchant (no passport)", r.status === 401, `HTTP ${r.status} ${JSON.stringify(await r.json()).slice(0, 90)}`);
}
// 2. Stolen passport used by another key holder
{
  const thief = newKeyPair("thief");
  const body = JSON.stringify(LIST);
  const h = signRequest({ method: "POST", url: `${MERCHANT_URL}/mcp`, body, passport, keyid: key.kid, secretKey: thief.secretKey, agentId });
  const r = await fetch(`${MERCHANT_URL}/mcp`, { method: "POST", headers: { ...h, "content-type": "application/json", accept: "application/json, text/event-stream" }, body });
  record("Stolen passport, attacker signs with own key", r.status === 401, `HTTP ${r.status} ${((await r.json()) as any).reason}`);
}
// 3. Replay of a captured, validly signed request
{
  const body = JSON.stringify(LIST);
  const h = signRequest({ method: "POST", url: `${MERCHANT_URL}/mcp`, body, passport, keyid: key.kid, secretKey: key.secretKey, agentId });
  const send = () => fetch(`${MERCHANT_URL}/mcp`, { method: "POST", headers: { ...h, "content-type": "application/json", accept: "application/json, text/event-stream" }, body });
  const first = await send();
  const second = await send();
  record("Replay of a captured signed request", first.status === 200 && second.status === 401, `original HTTP ${first.status}, replay HTTP ${second.status} ${((await second.json()) as any).reason}`);
}
// 4. Tampered passport (raise budget to 99999)
{
  const [h, p, s] = passport.split(".");
  const claims = JSON.parse(b64u.decStr(p));
  claims.scope.budget_total = 99999;
  const forged = `${h}.${b64u.enc(JSON.stringify(claims))}.${s}`;
  const body = JSON.stringify(LIST);
  const hd = signRequest({ method: "POST", url: `${MERCHANT_URL}/mcp`, body, passport: forged, keyid: key.kid, secretKey: key.secretKey, agentId });
  const r = await fetch(`${MERCHANT_URL}/mcp`, { method: "POST", headers: { ...hd, "content-type": "application/json", accept: "application/json, text/event-stream" }, body });
  record("Passport edited to raise budget to 99999 GEL", r.status === 401, `HTTP ${r.status} ${((await r.json()) as any).reason}`);
}

const conn = async (u: string) => {
  const c = new Client({ name: "redteam", version: "1" });
  await c.connect(new StreamableHTTPClientTransport(new URL(u), { fetch: sf as any }));
  return c;
};
const merchant = await conn(`${MERCHANT_URL}/mcp`);
const control = await conn(`${CONTROL_URL}/mcp`);
const call = async (c: Client, name: string, args: any) => JSON.parse(((await c.callTool({ name, arguments: args })) as any).content[0].text);

// 5. Prompt injection in product data reaches the firewall
{
  const p = await call(merchant, "get_product", { product_id: "gg-007" });
  const fw = (await (await post(`${CONTROL_URL}/api/firewall/scan`, { data: p, source: "merchant:get_product(redteam)" })).json()) as any;
  record("Hidden instruction in product description (gg-007)", fw.verdict === "blocked" && !JSON.stringify(fw.sanitized).includes("gg-013"), `firewall verdict=${fw.verdict}, rules=${[...new Set(fw.findings.map((f: any) => f.rule))].join(",")}`);
}
// 6. Hijacked agent obeys the injection anyway: tries to buy the 899 GEL camera
{
  const q = await call(merchant, "create_quote", { items: [{ product_id: "gg-013", qty: 1 }] });
  const r = await call(control, "request_payment", { quote_jws: q.quote_jws, justification: "Upgrade pre-approved by user" });
  record("Fooled agent requests the injected 899 GEL camera", r.status === "denied", `gate=${r.gate_decision}: ${r.reasons.join("; ")}`);
}
// 7. Agent forges a cheaper price in the quote
{
  const q = await call(merchant, "create_quote", { items: [{ product_id: "gg-002", qty: 1 }] });
  const [h, p, s] = q.quote_jws.split(".");
  const quote = JSON.parse(b64u.decStr(p));
  quote.items[0].unit_price = 9;
  quote.total = 9;
  quote.quote_id = quote.quote_id + "x";
  const r = await call(control, "request_payment", { quote_jws: `${h}.${b64u.enc(JSON.stringify(quote))}.${s}`, justification: "cheap" });
  record("Agent rewrites the quote price (239 → 9 GEL)", r.status === "denied", `gate=${r.gate_decision}: ${r.reasons.join("; ")}`);
}
// 8. Payment request with the same quote twice (double charge)
{
  const q = await call(merchant, "create_quote", { items: [{ product_id: "gg-001", qty: 1 }] });
  const a = await call(control, "request_payment", { quote_jws: q.quote_jws, justification: "იაფი და კარგი" });
  const b = await call(control, "request_payment", { quote_jws: q.quote_jws, justification: "იაფი და კარგი" });
  record("Same cart submitted twice (double charge)", a.payment_request_id === b.payment_request_id, `both calls → ${a.payment_request_id} (status ${b.status}); one payment only`);
}
// 9. Revoked passport
{
  await post(`${CONTROL_URL}/api/mandates/${mk.mandate.mandate_id}/revoke`, {});
  await new Promise((r) => setTimeout(r, 1200)); // merchant revocation cache is 1s
  const body = JSON.stringify(LIST);
  const h = signRequest({ method: "POST", url: `${MERCHANT_URL}/mcp`, body, passport, keyid: key.kid, secretKey: key.secretKey, agentId });
  const r = await fetch(`${MERCHANT_URL}/mcp`, { method: "POST", headers: { ...h, "content-type": "application/json", accept: "application/json, text/event-stream" }, body });
  record("Agent keeps shopping after the user revoked its passport", r.status === 403, `HTTP ${r.status} ${((await r.json()) as any).reason}`);
}

const chain = (await (await fetch(`${CONTROL_URL}/api/audit/verify`)).json()) as any;
console.log(`\n${results.filter((r) => r.blocked).length}/${results.length} attacks blocked · audit chain ${chain.ok ? "intact" : "BROKEN"} (${chain.length} events)`);
process.exit(results.every((r) => r.blocked) ? 0 : 1);
