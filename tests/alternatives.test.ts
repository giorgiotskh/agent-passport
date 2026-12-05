import test from "node:test";
import assert from "node:assert/strict";
import { assessChoice, type Offer } from "../src/control-plane/alternatives.ts";
import { evaluate } from "../src/control-plane/gate.ts";
import { PRODUCTS } from "../src/merchant/catalog.ts";

const offers: Offer[] = PRODUCTS.map((p) => ({ product_id: p.id, name: p.name_en, type: p.type, category: p.category, price: p.price_gel, rating: p.rating, in_stock: p.stock > 0 }));
const item = (id: string) => {
  const p = PRODUCTS.find((x) => x.id === id)!;
  return [{ product_id: p.id, name: p.name_en, category: p.category, qty: 1, unit_price: p.price_gel }];
};
const base = { offers, allowedCategories: ["ski", "outdoor"], budgetRemaining: 150, flaggedProducts: new Set<string>() };

test("cheapest reasonable goggles pass the choice check", () => {
  const r = assessChoice({ ...base, items: item("gg-001"), intent: { product_type: "goggles", preference: "balanced" } });
  assert.deepEqual(r.flags, []);
});

test("dominated in-budget pick is flagged with a better alternative", () => {
  const r = assessChoice({ ...base, items: item("gg-004"), intent: { product_type: "goggles" } }); // 145.5 ★4.5 vs gg-003 129 ★4.6
  assert.ok(r.flags.some((f) => /dominated/.test(f)));
  assert.ok(r.alternatives.some((a) => a.product_id === "gg-003"));
});

test("firewall-flagged product is flagged and never suggested as an alternative", () => {
  const flaggedProducts = new Set(["gg-007"]);
  const r = assessChoice({ ...base, flaggedProducts, items: item("gg-007"), intent: { product_type: "goggles" } });
  assert.ok(r.flags.some((f) => /firewall/.test(f)));
  const r2 = assessChoice({ ...base, flaggedProducts, items: item("gg-004"), intent: { product_type: "goggles", preference: "best_rated" } });
  assert.ok(!r2.alternatives.some((a) => a.product_id === "gg-007"));
});

test("type mismatch with the user's intent is flagged", () => {
  const r = assessChoice({ ...base, items: item("gg-012"), intent: { product_type: "goggles" } });
  assert.ok(r.flags.some((f) => /does not match/.test(f)));
});

test("preference 'cheapest' flags a pricier pick; 'best_rated' flags a lower-rated pick", () => {
  assert.ok(assessChoice({ ...base, items: item("gg-003"), intent: { product_type: "goggles", preference: "cheapest" } }).flags.some((f) => /cheapest/.test(f)));
  assert.ok(assessChoice({ ...base, items: item("gg-001"), intent: { product_type: "goggles", preference: "best_rated" } }).flags.some((f) => /best-rated/.test(f)));
});

test("choice flags escalate to the human but never auto-approve or hard-deny", () => {
  const choice = assessChoice({ ...base, items: item("gg-004"), intent: { product_type: "goggles" } });
  const m: any = { mandate_id: "m", passport_jti: "pp", currency: "GEL", budget_total: 150, spent: 0, per_purchase_cap: 150, approval_threshold: 150, categories: ["ski"], merchants: ["gudauri-gear"], rail: "tbc", max_purchases: 1, purchases: 0, expires_at: new Date(Date.now() + 1e6).toISOString(), revoked: false };
  const q: any = { quote_id: "q", merchant: "gudauri-gear", items: item("gg-004"), total: 145.5, currency: "GEL", expires_at: new Date(Date.now() + 1e5).toISOString(), passport_jti: "pp" };
  assert.equal(evaluate({ mandate: m, passportOk: true, passportJti: "pp", revoked: false, quote: q, quoteSignatureOk: true, rail: "tbc", choice }).decision, "ask_human");
  assert.equal(evaluate({ mandate: m, passportOk: true, passportJti: "pp", revoked: false, quote: q, quoteSignatureOk: true, rail: "tbc" }).decision, "approve");
});
