import { test } from "node:test";
import assert from "node:assert/strict";
import { mandateInput } from "../src/control-plane/input.ts";

test("mandate input rejects values that corrupt limits or crash issuance", () => {
  for (const b of [null, [], {budget_total: "abc"}, {budget_total: -1}, {budget_total: NaN},
    {categories: "ski"}, {categories: []}, {expires_in_hours: "abc"}, {max_purchases: 1.5},
    {rail: "typo"}, {intent: {min_rating: 7}}]) {
    assert.equal(mandateInput.safeParse(b).success, false, JSON.stringify(b));
  }
});

test("dashboard defaults and hosted checkout remain valid", () => {
  assert.equal(mandateInput.safeParse({}).success, true);
  assert.equal(mandateInput.safeParse({budget_total: 150, approval_threshold: 0,
    categories: ["ski"], rail: "tbc", tbc_rec_id: null,
    intent: {product_type: "goggles", preference: "balanced"}}).success, true);
});
