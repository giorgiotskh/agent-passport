Write src/payments/tbc-mock.ts (TypeScript, ESM, Node 24, only node: built-in imports).

It is an in-process MOCK of the TBC Bank E-Commerce (TPay Checkout) sandbox API, used when real sandbox credentials are unavailable. It must mimic the real API's shape: create payment -> customer approves -> bank sends callback -> merchant checks status; plus refund (cancel). Pre-authorization then completion is supported.

Export exactly:

export type TbcStatus = "Created" | "Processing" | "Succeeded" | "Failed" | "Expired" | "WaitingConfirm" | "CancelPaymentProcessing" | "PaymentCompletionProcessing" | "Returned" | "PartialReturned";
export type TbcPayment = { payId: string; status: TbcStatus; amount: { currency: "GEL"; total: number }; returnedAmount: number; preAuth: boolean; merchantPaymentId: string; resultCode: string; testCard: string; callbackUrl: string; createdAt: string; history: { at: string; status: TbcStatus; note?: string }[] };
export const TEST_CARDS: Record<string, { label: string; outcome: "success" | "insufficient_funds" | "do_not_honor" }> = {
  "4111111111111111": { label: "Visa test card (approves)", outcome: "success" },
  "4000000000000002": { label: "Visa test card (declined: insufficient funds)", outcome: "insufficient_funds" },
  "5555555555554444": { label: "Mastercard test card (approves)", outcome: "success" },
  "4000000000000069": { label: "Visa test card (declined: do not honor)", outcome: "do_not_honor" }
};
export class TbcMockGateway {
  constructor(opts?: { callbackDelayMs?: number });
  createPayment(req: { amount: { currency: "GEL"; total: number }; merchantPaymentId: string; callbackUrl: string; preAuth?: boolean; testCard: string; idempotencyKey: string }): TbcPayment;   // returns status "Created"; same idempotencyKey returns the same payment (no duplicate)
  getPayment(payId: string): TbcPayment | undefined;
  completePreAuth(payId: string, amount?: number): TbcPayment; // WaitingConfirm -> Succeeded
  cancel(payId: string, amount?: number): TbcPayment;            // Succeeded -> Returned (or PartialReturned if amount < total); throws Error if not Succeeded
}

Behavior: after createPayment, schedule (setTimeout callbackDelayMs, default 800) the simulated customer authorization: status -> Processing, then outcome from TEST_CARDS[testCard] (unknown card => do_not_honor): success -> "WaitingConfirm" if preAuth else "Succeeded" (resultCode "approved"); insufficient_funds/do_not_honor -> "Failed" with resultCode "insufficient_funds"/"do_not_honor". Then POST JSON {"PaymentId": payId} to callbackUrl with global fetch (ignore fetch errors, but retry up to 3 times with 500ms delay if response not ok). payId format "tbc_" + 16 hex chars from node:crypto randomBytes. Every status change appends to history with ISO time. Amounts rounded to 2 decimals. No placeholders.
