// TBC E-Commerce (TPay Checkout) HTTP client, written against developers.tbcbank.ge (fetched 2026-12-05):
//   POST {base}/v1/tpay/access-token            form: client_id, client_secret          header: apikey
//   POST {base}/v1/tpay/payments                create web payment (returns links[rel=approval_url])
//   GET  {base}/v1/tpay/payments/{payId}         payment details / status (+ resultCode)
//   POST {base}/v1/tpay/payments/{payId}/completion  complete pre-authorization {amount}
//   POST {base}/v1/tpay/payments/{payId}/cancel      cancel / refund {amount}
//   POST {base}/v1/tpay/payments/execution       charge a saved card {recId, money{amount,currency}, ...}
// All calls carry `apikey` + `Authorization: Bearer <token>` (token valid 1 day).
// The same client talks to the real API (TBC_MODE=live, base https://api.tbcbank.ge) or to our local mock
// server that implements the same endpoints (TBC_MODE=mock, default). See docs/tbc-tpay-notes.md.

export type TbcStatus =
  | "Created" | "Processing" | "Succeeded" | "Failed" | "Expired" | "WaitingConfirm"
  | "CancelPaymentProcessing" | "PaymentCompletionProcessing" | "Returned" | "PartialReturned";

export type TbcLink = { uri: string; method: string; rel: string };
export type TbcCreateResponse = { payId: string; status: TbcStatus; currency: string; amount: number; links: TbcLink[] | null; transactionId: string | null; preAuth: boolean; recId?: string | null; httpStatusCode: number; developerMessage?: string | null; userMessage?: string | null };
export type TbcPaymentDetails = TbcCreateResponse & { confirmedAmount?: number; returnedAmount?: number; resultCode?: string | null; paymentMethod?: number; recurringCard?: { recId: string; cardMask: string; expiryDate: string } | null; initiator?: string };

export class TbcApiError extends Error {
  constructor(public status: number, public body: any) {
    super(`TBC API ${status}: ${body?.title ?? ""} ${body?.detail ?? ""} ${body?.resultCode ?? ""}`.trim());
  }
  get resultCode(): string | undefined {
    return this.body?.resultCode;
  }
}

export type TbcConfig = { baseUrl: string; apiKey: string; clientId: string; clientSecret: string; mode: "mock" | "live" };

export function isAllowedSolanaRpc(url:string) { return url.replace(/\/$/,"")==="https://api.devnet.solana.com"; }

export function tbcConfigFromEnv(): TbcConfig {
  const mode = process.env.TBC_MODE === "live" ? "live" : "mock";
  if (mode === "live") {
    const missing = ["TBC_API_KEY", "TBC_CLIENT_ID", "TBC_CLIENT_SECRET"].filter((k) => !process.env[k]);
    if (missing.length) throw new Error(`TBC_MODE=live requires ${missing.join(", ")} (see .env.example)`);
  }
  return {
    mode,
    baseUrl: process.env.TBC_BASE_URL ?? (mode === "live" ? "https://api.tbcbank.ge" : `http://localhost:${process.env.MOCK_TBC_PORT ?? 4002}`),
    apiKey: process.env.TBC_API_KEY ?? "mock-apikey",
    clientId: process.env.TBC_CLIENT_ID ?? "mock-client",
    clientSecret: process.env.TBC_CLIENT_SECRET ?? "mock-secret",
  };
}

export class TbcClient {
  private token: { value: string; exp: number } | null = null;
  constructor(public cfg: TbcConfig) {}

  private async accessToken(): Promise<string> {
    if (this.token && Date.now() < this.token.exp - 60_000) return this.token.value;
    const r = await fetch(`${this.cfg.baseUrl}/v1/tpay/access-token`, {
      method: "POST",
      headers: { apikey: this.cfg.apiKey, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: this.cfg.clientId, client_secret: this.cfg.clientSecret }),
    });
    const j = (await r.json().catch(() => ({}))) as any;
    if (!r.ok) throw new TbcApiError(r.status, j);
    this.token = { value: j.access_token, exp: Date.now() + Number(j.expires_in ?? 86400) * 1000 };
    return this.token.value;
  }

  private async call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const r = await fetch(`${this.cfg.baseUrl}${path}`, {
      method,
      headers: { apikey: this.cfg.apiKey, authorization: `Bearer ${await this.accessToken()}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const j = (await r.json().catch(() => ({}))) as any;
    if (!r.ok) throw new TbcApiError(r.status, j);
    return j as T;
  }

  /** Web payment: the customer completes it on TBC's hosted page (links[rel=approval_url]). */
  createPayment(req: {
    amount: { currency: "GEL"; total: number }; returnurl: string; callbackUrl?: string; preAuth?: boolean;
    merchantPaymentId?: string; language?: "KA" | "EN"; description?: string; expirationMinutes?: number; saveCard?: boolean;
  }) {
    return this.call<TbcCreateResponse>("POST", "/v1/tpay/payments", req);
  }

  /** Charge a card saved earlier with saveCard=true (must be enabled for the merchant by the bank). */
  executeSavedCard(req: { recId: string; money: { amount: number; currency: "GEL" }; preAuth?: boolean; initiator?: "merchant"; merchantPaymentId?: string; extra?: string }) {
    return this.call<TbcPaymentDetails>("POST", "/v1/tpay/payments/execution", req);
  }

  getPayment(payId: string) {
    return this.call<TbcPaymentDetails>("GET", `/v1/tpay/payments/${encodeURIComponent(payId)}`);
  }

  completePreAuth(payId: string, amount: number) {
    return this.call<TbcPaymentDetails>("POST", `/v1/tpay/payments/${encodeURIComponent(payId)}/completion`, { amount });
  }

  cancel(payId: string, amount?: number) {
    return this.call<TbcPaymentDetails>("POST", `/v1/tpay/payments/${encodeURIComponent(payId)}/cancel`, amount === undefined ? {} : { amount });
  }
}

export const approvalUrl = (r: { links: TbcLink[] | null }) => r.links?.find((l) => l.rel === "approval_url")?.uri;

/** TBC result codes (developers.tbcbank.ge/docs/result-code) with Georgian text for the UI. */
export const RESULT_CODES: Record<string, { en: string; ka: string }> = {
  approved: { en: "transaction was approved", ka: "დადასტურებული" },
  decline_general: { en: "general error", ka: "ზოგადი შეცდომა" },
  decline_expired_card: { en: "card is expired", ka: "ვადაგასული ბარათი" },
  decline_suspected_fraud: { en: "declined due to suspected fraud", ka: "საეჭვო ტრანზაქცია" },
  decline_restricted_card: { en: "card is in restricted list", ka: "აკრძალული ბარათი" },
  decline_invalid_card_number: { en: "invalid card number", ka: "არასწორი ბარათის ნომერი" },
  decline_not_sufficient_funds: { en: "insufficient funds", ka: "არასაკმარისი თანხა" },
  decline_card_not_effective: { en: "card is not active", ka: "არააქტიური ბარათი" },
  check_with_acquirer: { en: "check with the acquirer", ka: "გადასამოწმებელია ექვაირერთან" },
};
