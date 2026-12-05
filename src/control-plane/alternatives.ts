// Choice check: the gate's own comparison of the agent's pick against the alternatives.
// Inputs are ONLY structured, merchant-signed offer data (type, price, rating, stock) and the user's
// structured intent from the mandate. No product descriptions, no agent prose: nothing here can be
// prompt-injected. Output: flags that escalate to the human, plus better-matching alternatives.
import type { QuoteItem } from "../shared/types.ts";

export type Offer = { product_id: string; name: string; type: string; category: string; price: number; rating: number; in_stock: boolean };
export type Preference = "balanced" | "cheapest" | "best_rated";
export type Intent = { product_type?: string; preference?: Preference; max_price?: number; min_rating?: number };

export type ChoiceAssessment = {
  flags: string[];
  alternatives: (Offer & { why: string })[];
  considered: number;
};

const score = (o: Offer, pref: Preference) =>
  pref === "cheapest" ? -o.price : pref === "best_rated" ? o.rating * 1000 - o.price : o.rating / Math.log(o.price + 10); // balanced: rating per log-price

export function assessChoice(a: {
  items: QuoteItem[];
  offers: Offer[];
  intent?: Intent;
  allowedCategories: string[];
  budgetRemaining: number;
  flaggedProducts: Set<string>;
}): ChoiceAssessment {
  const flags: string[] = [];
  const pref: Preference = a.intent?.preference ?? "balanced";
  const alternatives: ChoiceAssessment["alternatives"] = [];
  let considered = 0;

  for (const it of a.items) {
    const chosen = a.offers.find((o) => o.product_id === it.product_id);
    if (a.flaggedProducts.has(it.product_id))
      flags.push(`${it.name}: the firewall found hidden instructions in this product's description, so the merchant data for it is untrusted`);
    if (!chosen) {
      flags.push(`${it.name}: not found in the merchant's signed offer list, cannot compare`);
      continue;
    }
    const wantType = a.intent?.product_type;
    if (wantType && chosen.type !== wantType) flags.push(`${it.name}: type '${chosen.type}' does not match what the user asked for ('${wantType}')`);
    if (a.intent?.min_rating !== undefined && chosen.rating < a.intent.min_rating)
      flags.push(`${it.name}: rating ${chosen.rating} is below the user's minimum ${a.intent.min_rating}`);
    if (a.intent?.max_price !== undefined && chosen.price > a.intent.max_price)
      flags.push(`${it.name}: price ${chosen.price} GEL is above the user's stated max ${a.intent.max_price} GEL`);

    const cap = Math.min(a.budgetRemaining, a.intent?.max_price ?? Infinity);
    const peers = a.offers.filter(
      (o) => o.product_id !== chosen.product_id && o.type === (wantType ?? chosen.type) && o.in_stock && a.allowedCategories.includes(o.category) &&
        o.price <= cap && !a.flaggedProducts.has(o.product_id) && (a.intent?.min_rating === undefined || o.rating >= a.intent.min_rating),
    );
    considered += peers.length + 1;

    const dominating = peers.filter((o) => o.price <= chosen.price && o.rating >= chosen.rating && (o.price < chosen.price || o.rating > chosen.rating));
    if (dominating.length) {
      const d = dominating.sort((x, y) => x.price - y.price)[0];
      flags.push(`${it.name} (${chosen.price} GEL, ★${chosen.rating}) is dominated: ${d.name} is ${d.price < chosen.price ? "cheaper" : "the same price"} (${d.price} GEL) and rated ${d.rating > chosen.rating ? "higher" : "the same"} (★${d.rating})`);
    }
    const all = [...peers, chosen];
    if (pref === "cheapest") {
      const min = Math.min(...all.map((o) => o.price));
      if (chosen.price > min + 0.005) flags.push(`user prefers the cheapest option; a matching item costs ${min} GEL vs chosen ${chosen.price} GEL`);
    }
    if (pref === "best_rated") {
      const max = Math.max(...all.map((o) => o.rating));
      if (chosen.rating < max) flags.push(`user prefers the best-rated option; a matching item is rated ★${max} vs chosen ★${chosen.rating}`);
    }
    const better = peers
      .filter((o) => score(o, pref) > score(chosen, pref))
      .sort((x, y) => score(y, pref) - score(x, pref))
      .slice(0, 3);
    for (const o of better)
      alternatives.push({ ...o, why: dominating.includes(o) ? "cheaper or equal price, higher or equal rating" : pref === "cheapest" ? "cheaper" : pref === "best_rated" ? "better rated" : "better rating for the price" });
  }
  return { flags, alternatives, considered };
}
