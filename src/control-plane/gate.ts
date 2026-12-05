// Mandate Gate: deterministic policy, no LLM. Decides approve / deny / ask_human for a cart.
// Everything here is plain code the agent cannot talk its way around.
import type { Mandate, Quote, Rail } from "../shared/types.ts";
import { round2 } from "../shared/types.ts";
import type { ChoiceAssessment } from "./alternatives.ts";

export type GateInput = {
  mandate: Mandate | undefined;
  passportOk: boolean;
  passportError?: string;
  passportJti: string;
  revoked: boolean;
  quote: Quote;
  quoteSignatureOk: boolean;
  rail: Rail;
  /** The gate's own comparison of the pick vs. merchant-signed alternatives (see alternatives.ts). */
  choice?: ChoiceAssessment;
  now?: Date;
};

export type GateDecision = { decision: "approve" | "deny" | "ask_human"; reasons: string[]; checks: { name: string; ok: boolean; detail: string }[] };

export const MAX_QTY_PER_ITEM = 3;

export function evaluate(i: GateInput): GateDecision {
  const now = i.now ?? new Date();
  const checks: GateDecision["checks"] = [];
  const deny: string[] = [];
  const ask: string[] = [];
  const check = (name: string, ok: boolean, detail: string, onFail: "deny" | "ask" = "deny") => {
    checks.push({ name, ok, detail });
    if (!ok) (onFail === "deny" ? deny : ask).push(detail);
  };

  const m = i.mandate;
  check("passport_valid", i.passportOk, i.passportOk ? "passport signature valid" : `passport invalid: ${i.passportError}`);
  if (!m) {
    check("mandate_exists", false, "no mandate for this passport");
    return { decision: "deny", reasons: deny, checks };
  }
  check("passport_matches_mandate", i.passportJti === m.passport_jti, "passport is the one issued for this mandate");
  check("not_revoked", !i.revoked && !m.revoked, i.revoked || m.revoked ? "passport/mandate revoked by the user" : "not revoked");
  check("not_expired", new Date(m.expires_at) > now, new Date(m.expires_at) > now ? "mandate not expired" : `mandate expired at ${m.expires_at}`);
  check("quote_signed_by_merchant", i.quoteSignatureOk, i.quoteSignatureOk ? "quote signature from merchant verified" : "quote signature invalid (price could be forged)");
  check("quote_not_expired", new Date(i.quote.expires_at) > now, new Date(i.quote.expires_at) > now ? "quote valid" : "quote expired, re-quote needed");
  check("quote_bound_to_passport", i.quote.passport_jti === m.passport_jti, "quote issued to this passport");
  check("merchant_allowed", m.merchants.includes(i.quote.merchant), `merchant '${i.quote.merchant}' ${m.merchants.includes(i.quote.merchant) ? "is" : "is NOT"} in allowlist [${m.merchants.join(", ")}]`);
  check("currency", i.quote.currency === m.currency, `currency ${i.quote.currency}`);
  check("rail_allowed", i.rail === m.rail, `rail '${i.rail}' ${i.rail === m.rail ? "matches" : "does not match"} mandate rail '${m.rail}'`);

  const badCats = i.quote.items.filter((it) => !m.categories.includes(it.category));
  check("categories_allowed", badCats.length === 0, badCats.length ? `category not allowed: ${badCats.map((b) => `${b.name} (${b.category})`).join(", ")}` : `all items in [${m.categories.join(", ")}]`);

  const sum = round2(i.quote.items.reduce((s, it) => s + it.unit_price * it.qty, 0));
  check("total_consistent", sum === round2(i.quote.total), `items sum ${sum} vs quote total ${i.quote.total}`);
  const bigQty = i.quote.items.filter((it) => it.qty > MAX_QTY_PER_ITEM || it.qty < 1);
  check("quantity_sane", bigQty.length === 0, bigQty.length ? `unusual quantity: ${bigQty.map((b) => `${b.name} x${b.qty}`).join(", ")}` : "quantities sane", "ask");

  check("purchase_count", m.purchases < m.max_purchases, `purchases ${m.purchases}/${m.max_purchases}`);
  const remaining = round2(m.budget_total - m.spent);
  check("within_budget", i.quote.total <= remaining, `total ${i.quote.total} GEL vs remaining budget ${remaining} GEL`);
  // Soft limits: within budget but above the user's comfort line -> human decides.
  check("per_purchase_cap", i.quote.total <= m.per_purchase_cap, `total ${i.quote.total} GEL vs per-purchase cap ${m.per_purchase_cap} GEL`, "ask");
  check("approval_threshold", i.quote.total <= m.approval_threshold, `total ${i.quote.total} GEL vs auto-approve threshold ${m.approval_threshold} GEL`, "ask");

  for (const f of i.choice?.flags ?? []) check("choice_check", false, `choice check: ${f}`, "ask");
  if (i.choice && !i.choice.flags.length) checks.push({ name: "choice_check", ok: true, detail: `pick is consistent with ${i.choice.considered} signed offers and the user's intent` });

  if (deny.length) return { decision: "deny", reasons: deny, checks };
  if (ask.length) return { decision: "ask_human", reasons: ask, checks };
  return { decision: "approve", reasons: ["all mandate checks passed"], checks };
}

/** The approval text the human sees is generated here from verified data, never from agent or merchant prose. */
export type ApprovalCard = {
  merchant: string; total: number; rail: Rail; remaining_budget: number;
  items: { name: string; qty: number; unit_price: number; category: string }[];
  reasons: string[];
  alternatives: { product_id: string; name: string; price: number; rating: number; why: string }[];
};

export function approvalCard(m: Mandate, q: Quote, rail: Rail, reasons: string[], choice?: ChoiceAssessment): ApprovalCard {
  return {
    merchant: q.merchant, total: q.total, rail, remaining_budget: round2(m.budget_total - m.spent),
    items: q.items.map((it) => ({ name: it.name, qty: it.qty, unit_price: it.unit_price, category: it.category })),
    reasons,
    alternatives: (choice?.alternatives ?? []).map((a) => ({ product_id: a.product_id, name: a.name, price: a.price, rating: a.rating, why: a.why })),
  };
}

export function approvalSummary(m: Mandate, q: Quote, rail: Rail, reasons: string[], choice?: ChoiceAssessment): string {
  const c = approvalCard(m, q, rail, reasons, choice);
  const items = c.items.map((it) => `${it.name} ×${it.qty} — ${it.unit_price} GEL [${it.category}]`).join("; ");
  const alts = c.alternatives.map((a) => `${a.name} — ${a.price} GEL, ★${a.rating} (${a.why})`);
  return (
    `მერჩანტი: ${c.merchant} · ჯამი: ${c.total} ₾ · არხი: ${rail.toUpperCase()} · დარჩენილი ბიუჯეტი: ${c.remaining_budget} ₾\n` +
    `Items: ${items}\nWhy you are asked: ${reasons.join("; ")}` +
    (alts.length ? `\nAlternatives (merchant-signed offers): ${alts.join("; ")}` : "")
  );
}
