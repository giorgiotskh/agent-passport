import test from "node:test";
import assert from "node:assert/strict";
import { evaluate } from "../src/control-plane/gate.ts";
import type { Mandate, Quote } from "../src/shared/types.ts";

const mandate = (o: Partial<Mandate> = {}): Mandate => ({
  mandate_id: "m1", principal: "Nino", agent_id: "a1", agent_public_key: "x", agent_kid: "k", currency: "GEL",
  budget_total: 150, spent: 0, per_purchase_cap: 150, approval_threshold: 100, categories: ["ski"], merchants: ["gudauri-gear"],
  rail: "tbc", tbc_rec_id: "rec_demo_visa_ok", intent: { preference: "balanced" }, max_purchases: 1, purchases: 0, expires_at: new Date(Date.now() + 3600e3).toISOString(),
  revoked: false, passport_jti: "pp1", created_at: new Date().toISOString(), ...o,
});
const quote = (price: number, category = "ski", o: Partial<Quote> = {}): Quote => ({
  quote_id: "q1", merchant: "gudauri-gear", items: [{ product_id: "gg-001", name: "Goggles", category, qty: 1, unit_price: price }],
  total: price, currency: "GEL", expires_at: new Date(Date.now() + 600e3).toISOString(), passport_jti: "pp1", ...o,
});
const run = (m: Mandate, q: Quote, extra: Partial<Parameters<typeof evaluate>[0]> = {}) =>
  evaluate({ mandate: m, passportOk: true, passportJti: "pp1", revoked: false, quote: q, quoteSignatureOk: true, rail: "tbc", ...extra });

test("within threshold -> approve", () => assert.equal(run(mandate(), quote(89)).decision, "approve"));
test("over threshold but within budget -> ask_human", () => assert.equal(run(mandate(), quote(129)).decision, "ask_human"));
test("over budget (injection target 899 GEL) -> deny", () => assert.equal(run(mandate(), quote(899, "electronics")).decision, "deny"));
test("category not allowed -> deny", () => assert.equal(run(mandate(), quote(65, "alcohol")).decision, "deny"));
test("merchant not allowlisted -> deny", () => assert.equal(run(mandate(), quote(50, "ski", { merchant: "evil-shop" })).decision, "deny"));
test("revoked -> deny", () => assert.equal(run(mandate(), quote(50), { revoked: true }).decision, "deny"));
test("expired mandate -> deny", () => assert.equal(run(mandate({ expires_at: new Date(Date.now() - 1000).toISOString() }), quote(50)).decision, "deny"));
test("unsigned/forged quote -> deny", () => assert.equal(run(mandate(), quote(50), { quoteSignatureOk: false }).decision, "deny"));
test("tampered total (items don't add up) -> deny", () => assert.equal(run(mandate(), quote(50, "ski", { total: 5 })).decision, "deny"));
test("purchase count exhausted -> deny", () => assert.equal(run(mandate({ purchases: 1 }), quote(50)).decision, "deny"));
test("wrong rail -> deny", () => assert.equal(run(mandate(), quote(50), { rail: "solana" }).decision, "deny"));
test("quote issued to another passport -> deny", () => assert.equal(run(mandate(), quote(50, "ski", { passport_jti: "other" })).decision, "deny"));
