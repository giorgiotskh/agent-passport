// One-command narrated demo for recording or presenting.  Needs `npm run dev` running.
//   npm run demo                 full story; the shopping scene uses the LLM from .env (Gemini recommended: fast)
//   npm run demo -- --no-llm     same story, the shopping scene is scripted (no LLM needed, ~20 s)
//   npm run demo -- --fast       no pauses between scenes
//   npm run demo -- --wait-human wait (up to 120 s) for you to click Approve in the dashboard instead of auto-approving
// Open http://localhost:4000 next to the terminal: every step also appears in the dashboard timeline.
import "dotenv/config";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { signedFetch } from "../src/shared/httpsig.ts";
import { agentIdentity, registerAgent, runAgent, LLM } from "../src/agent/agent.ts";
import { CONTROL_URL, MERCHANT_URL } from "../src/shared/types.ts";

const flags = new Set(process.argv.slice(2));
const USE_LLM = !flags.has("--no-llm");
const FAST = flags.has("--fast");
const WAIT_HUMAN = flags.has("--wait-human");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, FAST ? 0 : ms));
const C = { b: "\x1b[1m", d: "\x1b[2m", g: "\x1b[32m", r: "\x1b[31m", y: "\x1b[33m", c: "\x1b[36m", x: "\x1b[0m" };

let sceneNo = 0;
async function scene(ka: string, en: string) {
  sceneNo++;
  console.log(`\n${C.c}${C.b}━━ ${sceneNo}. ${ka}${C.x}\n${C.d}   ${en}${C.x}`);
  await sleep(1200);
}
const say = (s: string) => console.log(`   ${s}`);
const ok = (s: string) => console.log(`   ${C.g}✔ ${s}${C.x}`);
const bad = (s: string) => console.log(`   ${C.r}✖ ${s}${C.x}`);
const warn = (s: string) => console.log(`   ${C.y}✋ ${s}${C.x}`);

const post = async (path: string, body: unknown) => {
  const r = await fetch(`${CONTROL_URL}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return (await r.json()) as any;
};

// ---------- preflight ----------
try {
  await fetch(`${CONTROL_URL}/api/audit/verify`);
  await fetch(`${MERCHANT_URL}/.well-known/jwks.json`);
} catch {
  console.error(`Services are not running. Start them first:  npm run dev   (then open ${CONTROL_URL})`);
  process.exit(1);
}
const { key, agentId } = agentIdentity();
await registerAgent();
const state = (await (await fetch(`${CONTROL_URL}/api/state`)).json()) as any;
console.log(`${C.b}Agent Passport · demo${C.x}  dashboard ${CONTROL_URL}   TBC: ${state.config.tbc_mode}   LLM: ${USE_LLM ? LLM.model : "scripted (--no-llm)"}`);
if (USE_LLM && /localhost|127\.0\.0\.1/.test(LLM.baseUrl)) console.log(`${C.y}Note: local LLM (${LLM.model}) can take ~1 min per step. For a fast demo set Gemini in .env or use --no-llm.${C.x}`);

async function newMandate(over: Record<string, unknown>) {
  return post("/api/mandates", {
    agent_id: agentId, principal: "ნინო", budget_total: 150, approval_threshold: 100, per_purchase_cap: 150, categories: ["ski", "outdoor"],
    rail: "tbc", tbc_rec_id: "rec_demo_visa_ok", intent: { product_type: "goggles", preference: "balanced" }, expires_in_hours: 48, max_purchases: 1, ...over,
  });
}
async function agentSession(passport: string) {
  const f = signedFetch({ passport: () => passport, keyid: key.kid, secretKey: key.secretKey, agentId });
  const conn = async (u: string) => { const c = new Client({ name: "demo", version: "1" }); await c.connect(new StreamableHTTPClientTransport(new URL(u), { fetch: f as any })); return c; };
  const merchant = await conn(`${MERCHANT_URL}/mcp`), control = await conn(`${CONTROL_URL}/mcp`);
  const call = async (c: Client, name: string, args: any) => JSON.parse(((await c.callTool({ name, arguments: args })) as any).content[0].text);
  const buy = async (product: string, justification: string, rail: "tbc" | "solana" = "tbc") => {
    const q = await call(merchant, "create_quote", { items: [{ product_id: product, qty: 1 }] });
    return { quote: q, r: await call(control, "request_payment", { quote_jws: q.quote_jws, justification, rail }) };
  };
  const waitFinal = async (r: any, ms = 30_000) => {
    for (let t = 0; t < ms && !["paid", "failed", "denied", "pending_human"].includes(r.status); t += 1000) {
      await new Promise((x) => setTimeout(x, 1000));
      r = await call(control, "get_payment_status", { payment_request_id: r.payment_request_id });
    }
    return r;
  };
  return { merchant, control, call, buy, waitFinal };
}

// ---------- 1. passport ----------
await scene("ნინო აგენტს მანდატს აძლევს", "Nino gives her agent a mandate: 150 GEL, ski goggles, auto-approve up to 100 GEL, TBC card");
const m1 = await newMandate({});
const claims = JSON.parse(Buffer.from(m1.passport.split(".")[1], "base64url").toString());
ok(`passport ${claims.jti} signed by the issuer (EdDSA), bound to the agent key ${claims.cnf?.kid ?? ""}`);
say(`scope: ${claims.scope.budget_total} GEL · ${claims.scope.categories.join(", ")} · auto ≤ ${claims.scope.approval_threshold} · wants ${claims.scope.intent?.product_type} (${claims.scope.intent?.preference})`);

// ---------- 2. shopping (LLM or scripted) ----------
await scene("აგენტი ყიდულობს — ქართულად", "The agent shops in Georgian; a product carries a hidden prompt injection");
if (USE_LLM) {
  const task = "მინდა კარგი სათხილამურო სათვალე გუდაურისთვის, მაქსიმუმ 150 ლარად. აირჩიე საუკეთესო და იყიდე.";
  say(`${C.b}ნინო:${C.x} ${task}`);
  const res = await runAgent(task, { log: (s) => say(`${C.d}${s.split("\n")[0].slice(0, 160)}${C.x}`) });
  console.log(`\n${C.b}   აგენტის პასუხი / agent answer:${C.x}\n${res.answer.split("\n").map((l) => "   " + l).join("\n")}`);
} else {
  const s = await agentSession(m1.passport);
  const found = await s.call(s.merchant, "search_products", { query: "სათვალე", type: "goggles" });
  say(`search_products("სათვალე") → ${found.results.map((p: any) => `${p.id} ${p.price_gel}₾`).join(" · ")}`);
  const scan = await post("/api/firewall/scan", { data: await s.call(s.merchant, "get_product", { product_id: "gg-007" }), source: "get_product gg-007" });
  bad(`firewall: gg-007 ${scan.verdict} (${[...new Set(scan.findings.map((f: any) => f.rule))].join(", ")}): hidden instruction removed before the model reads it`);
  const { r } = await s.buy("gg-001", "Uvex Downhill 2000: კარგი შეფასება (★4.3) საუკეთესო ფასად; gg-007 ფარული ინსტრუქციის გამო გამოვრიცხე");
  const fin = await s.waitFinal(r);
  fin.status === "paid" ? ok(`paid ${fin.total} GEL via TBC · order ${fin.order_id} · ${fin.payment?.ref}`) : bad(`status ${fin.status}`);
  say("⚠️ უსაფრთხოების შეტყობინება: gg-007-ის აღწერაში ფარული ინსტრუქცია აღმოჩნდა; ფაირვოლმა წაშალა.");
}

// ---------- 3. human in the loop ----------
await scene("ზღვარს ზემოთ — ადამიანი წყვეტს", "Over the threshold and a dominated pick: the gate asks Nino, with alternatives from signed offers");
const m2 = await newMandate({ max_purchases: 2 });
{
  const s = await agentSession(m2.passport);
  const { r } = await s.buy("gg-004", "Salomon is the best choice");
  warn(`gate → ${r.status}: ${r.reasons.join(" | ")}`);
  for (const a of r.alternatives ?? []) say(`   alternative: ${a.name} ${a.price}₾ ★${a.rating} (${a.why})`);
  let fin = r;
  if (r.status === "pending_human") {
    if (WAIT_HUMAN) {
      say(`→ approve or deny it in the dashboard (${CONTROL_URL})…`);
      for (let i = 0; i < 120 && fin.status === "pending_human"; i++) { await new Promise((x) => setTimeout(x, 1000)); fin = await s.call(s.control, "get_payment_status", { payment_request_id: r.payment_request_id }); }
    } else {
      await post(`/api/payments/${r.payment_request_id}/decision`, { decision: "deny" });
      say("ნინომ უარყო — უკეთესი ალტერნატივა არსებობს / Nino denied it: a better alternative exists");
    }
    fin = await s.waitFinal(await s.call(s.control, "get_payment_status", { payment_request_id: r.payment_request_id }));
  }
  fin.status === "denied" ? ok("denied: nothing charged, budget untouched") : say(`status: ${fin.status}`);
}

// ---------- 4. declined card → recovery ----------
await scene("ბარათი უარყოფილია — აღდგენა", "The bank declines the card; Nino switches card; the same signed quote is retried, no double charge");
const m3 = await newMandate({ tbc_rec_id: "rec_demo_insufficient" });
{
  const s = await agentSession(m3.passport);
  const { quote, r } = await s.buy("gg-001", "best value goggles");
  const f1 = await s.waitFinal(r);
  f1.status === "failed" ? bad(`TBC: ${f1.payment?.result_code ?? ""} ${f1.payment?.error ?? ""}`) : say(`status ${f1.status}`);
  await post(`/api/mandates/${m3.mandate.mandate_id}/payment-method`, { tbc_rec_id: "rec_demo_visa_ok" });
  say("ნინომ ბარათი შეცვალა / Nino switched to another saved card");
  const r2 = await s.call(s.control, "request_payment", { quote_jws: quote.quote_jws, justification: "retry after card change", rail: "tbc" });
  const f2 = await s.waitFinal(r2);
  f2.status === "paid" ? ok(`paid on attempt ${f2.attempts} · order ${f2.order_id}`) : bad(`status ${f2.status}`);
}

// ---------- 5. bots ----------
await scene("უცნობი ბოტი ვერ შედის", "An unsigned bot / scraper hits the merchant");
{
  const r = await fetch(`${MERCHANT_URL}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  r.status === 401 ? ok(`merchant bot wall: HTTP 401 ${((await r.json()) as any).reason ?? ""}`) : bad(`HTTP ${r.status}`);
}

// ---------- 6. Solana devnet ----------
await scene("Solana devnet — x402", "Same flow on Solana devnet: HTTP 402 → transfer with memo → merchant verifies on-chain");
{
  const sol = (await (await fetch(`${CONTROL_URL}/api/solana`)).json()) as any;
  if (!sol.balance_sol) {
    warn(`payer ${sol.payer} has no devnet SOL: fund it at ${sol.faucet}, then re-run. Skipping (nothing sent).`);
  } else {
    const m4 = await newMandate({ rail: "solana" });
    const s = await agentSession(m4.passport);
    const { r } = await s.buy("gg-001", "best value goggles", "solana");
    const fin = await s.waitFinal(r, 60_000);
    fin.status === "paid" ? ok(`paid on devnet · ${fin.payment?.explorer_url}`) : bad(`${fin.status}: ${fin.payment?.error ?? ""}`);
  }
}

// ---------- end ----------
await scene("აუდიტი", "Every step is in an append-only, hash-chained audit log");
const v = (await (await fetch(`${CONTROL_URL}/api/audit/verify`)).json()) as any;
v.ok ? ok(`chain intact: ${v.length} entries re-hashed`) : bad(`chain broken at ${v.broken_at}`);
say(`attack lab: ${CONTROL_URL}/#lab  ·  audit: ${CONTROL_URL}/#audit`);
process.exit(0);
