export const CONTROL_URL = process.env.CONTROL_URL ?? "http://localhost:4000";
export const MERCHANT_URL = process.env.MERCHANT_URL ?? "http://localhost:4001";
export const MERCHANT_ID = "gudauri-gear";
export const ISSUER = "agent-passport-issuer";

export type Rail = "tbc" | "solana";

/** What the user actually wants (structured, so the gate can check the agent's pick against it). */
export type Intent = { product_type?: string; preference?: "balanced" | "cheapest" | "best_rated"; max_price?: number; min_rating?: number; note?: string };

/** Intent mandate (AP2-style): what the human allows the agent to do. */
export type Mandate = {
  mandate_id: string;
  principal: string;
  agent_id: string;
  agent_public_key: string;
  agent_kid: string;
  currency: "GEL";
  budget_total: number;
  spent: number;
  per_purchase_cap: number;
  approval_threshold: number;
  categories: string[];
  merchants: string[];
  rail: Rail;
  /** TBC saved-card id (recId) the signer may charge; null = hosted TBC checkout page (human enters the card). */
  tbc_rec_id: string | null;
  intent: Intent;
  max_purchases: number;
  purchases: number;
  expires_at: string;
  revoked: boolean;
  passport_jti: string;
  created_at: string;
};

/** Passport claims: who the agent is, whom it acts for, what it may spend. */
export type PassportClaims = {
  iss: string;
  sub: string; // agent_id
  principal: string;
  mandate_id: string;
  cnf: { kid: string; x: string }; // agent key the passport is bound to
  scope: {
    currency: "GEL";
    budget_total: number;
    per_purchase_cap: number;
    approval_threshold: number;
    categories: string[];
    merchants: string[];
    rails: Rail[];
    intent: Intent;
  };
  iat: number;
  exp: number;
  jti: string;
  nonce: string;
};

export type QuoteItem = { product_id: string; name: string; category: string; qty: number; unit_price: number };

/** Merchant-signed quote: the price comes from the merchant, never from the agent. */
export type Quote = {
  quote_id: string;
  merchant: string;
  items: QuoteItem[];
  total: number;
  currency: "GEL";
  expires_at: string;
  passport_jti: string;
};

/** Cart mandate (AP2-style): the exact cart approved by the gate or the human, signed by the control plane. */
export type CartMandateClaims = {
  iss: string;
  typ: "cart_mandate";
  mandate_id: string;
  passport_jti: string;
  merchant: string;
  quote_id: string;
  cart_hash: string;
  total: number;
  currency: "GEL";
  rail: Rail;
  approved_by: "gate" | "human";
  /** hash of the intent mandate (the user's limits); goes into the Solana memo */
  mandate_hash: string;
  iat: number;
  exp: number;
};

export type PaymentStatus = "pending_human" | "approved" | "denied" | "paying" | "paid" | "failed" | "refunded";

export type PaymentRequest = {
  id: string;
  mandate_id: string;
  merchant: string;
  quote_id: string;
  quote: Quote;
  quote_jws: string;
  items: { name: string; qty: number; price: number; category: string }[];
  total: number;
  currency: "GEL";
  rail: Rail;
  status: PaymentStatus;
  gate: { decision: "approve" | "deny" | "ask_human"; reasons: string[] };
  approval_summary: string;
  approval?: {
    merchant: string; total: number; rail: Rail; remaining_budget: number;
    items: { name: string; qty: number; unit_price: number; category: string }[];
    reasons: string[]; alternatives: { product_id: string; name: string; price: number; rating: number; why: string }[];
  };
  justification: string;
  attempts: number;
  cart_mandate?: string;
  order_id?: string;
  payment: null | { rail: Rail; ref: string; status: string; explorer_url?: string; approval_url?: string; error?: string; result_code?: string; memo?: string };
  refund?: { ref: string; explorer_url?: string; reason: string; at: string };
  created_at: string;
};

export const round2 = (n: number) => Math.round(n * 100) / 100;
