// MOCK of the TBC E-Commerce (TPay Checkout) sandbox, used while real sandbox credentials are unavailable.
// Mirrors the real flow: create payment -> customer authorizes (test card) -> bank callback -> merchant
// re-queries status -> pre-auth completion (capture) -> cancel/refund. Test cards only, no real money.
import { randomBytes } from "node:crypto";

export type TbcStatus = "Created" | "Processing" | "Succeeded" | "Failed" | "Expired" | "WaitingConfirm" | "Returned" | "PartialReturned";
export type TbcPayment = {
  payId: string; status: TbcStatus; amount: { currency: "GEL"; total: number }; returnedAmount: number; preAuth: boolean;
  merchantPaymentId: string; resultCode: string; testCard: string; callbackUrl: string; createdAt: string;
  history: { at: string; status: TbcStatus; note?: string }[];
};

export const TEST_CARDS: Record<string, { label: string; outcome: "success" | "insufficient_funds" | "do_not_honor" }> = {
  "4111111111111111": { label: "Visa test card (approves)", outcome: "success" },
  "5555555555554444": { label: "Mastercard test card (approves)", outcome: "success" },
  "4000000000000002": { label: "Visa test card (declined: insufficient funds)", outcome: "insufficient_funds" },
  "4000000000000069": { label: "Visa test card (declined: do not honor)", outcome: "do_not_honor" },
};

const r2 = (n: number) => Math.round(n * 100) / 100;

export class TbcMockGateway {
  private payments = new Map<string, TbcPayment>();
  private idem = new Map<string, string>();
  constructor(private opts: { callbackDelayMs?: number } = {}) {}

  private set(p: TbcPayment, status: TbcStatus, note?: string) {
    p.status = status;
    p.history.push({ at: new Date().toISOString(), status, note });
  }

  private async callback(p: TbcPayment) {
    for (let i = 0; i < 3; i++) {
      try {
        const r = await fetch(p.callbackUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ PaymentId: p.payId }) });
        if (r.ok) return;
      } catch { /* retry */ }
      await new Promise((res) => setTimeout(res, 500));
    }
  }

  createPayment(req: { amount: { currency: "GEL"; total: number }; merchantPaymentId: string; callbackUrl: string; preAuth?: boolean; testCard: string; idempotencyKey: string }): TbcPayment {
    const existing = this.idem.get(req.idempotencyKey);
    if (existing) return this.payments.get(existing)!; // idempotent: a retry never creates a second charge
    const p: TbcPayment = {
      payId: `tbc_${randomBytes(8).toString("hex")}`, status: "Created", amount: { currency: "GEL", total: r2(req.amount.total) },
      returnedAmount: 0, preAuth: !!req.preAuth, merchantPaymentId: req.merchantPaymentId, resultCode: "", testCard: req.testCard,
      callbackUrl: req.callbackUrl, createdAt: new Date().toISOString(), history: [],
    };
    this.set(p, "Created");
    this.payments.set(p.payId, p);
    this.idem.set(req.idempotencyKey, p.payId);
    setTimeout(() => {
      this.set(p, "Processing", "customer authorization (test card)");
      const outcome = TEST_CARDS[req.testCard]?.outcome ?? "do_not_honor";
      if (outcome === "success") {
        p.resultCode = "approved";
        this.set(p, p.preAuth ? "WaitingConfirm" : "Succeeded", p.preAuth ? "pre-authorized, awaiting completion" : undefined);
      } else {
        p.resultCode = outcome;
        this.set(p, "Failed", outcome);
      }
      void this.callback(p);
    }, this.opts.callbackDelayMs ?? 800);
    return p;
  }

  getPayment(payId: string) {
    return this.payments.get(payId);
  }

  completePreAuth(payId: string, amount?: number): TbcPayment {
    const p = this.payments.get(payId);
    if (!p) throw new Error("payment_not_found");
    if (p.status === "Succeeded") return p;
    if (p.status !== "WaitingConfirm") throw new Error(`cannot complete payment in status ${p.status}`);
    if (amount !== undefined && r2(amount) > p.amount.total) throw new Error("completion amount exceeds authorized amount");
    if (amount !== undefined) p.amount.total = r2(amount);
    this.set(p, "Succeeded", "pre-auth completed (captured)");
    return p;
  }

  cancel(payId: string, amount?: number): TbcPayment {
    const p = this.payments.get(payId);
    if (!p) throw new Error("payment_not_found");
    if (p.status === "WaitingConfirm") {
      this.set(p, "Returned", "pre-auth released");
      return p;
    }
    if (p.status !== "Succeeded" && p.status !== "PartialReturned") throw new Error(`cannot cancel payment in status ${p.status}`);
    const amt = r2(amount ?? p.amount.total - p.returnedAmount);
    p.returnedAmount = r2(p.returnedAmount + amt);
    this.set(p, p.returnedAmount >= p.amount.total ? "Returned" : "PartialReturned", `refunded ${amt} GEL`);
    return p;
  }
}
