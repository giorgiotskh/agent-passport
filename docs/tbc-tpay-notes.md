# TBC E-Commerce (TPay) integration notes

Source: developers.tbcbank.ge (`llms.txt` index, pages fetched as Markdown on 2026-12-05): *API Overview*, *Create E-Commerce payment*, *Get E-Commerce payment details*, *Cancel E-Commerce payment*, *Complete pre-authorized payment*, *Execute recurring payment*, *Get access token*, *Result Code*, *FAQ*.

## What we implement ([src/payments/tbc-client.ts](../src/payments/tbc-client.ts))

| Call | Endpoint (from the API reference) | Used for |
|---|---|---|
| Access token | `POST /v1/tpay/access-token`, form `client_id`, `client_secret`, header `apikey` | Bearer token, cached ~1 day (`expires_in`) |
| Create payment | `POST /v1/tpay/payments` with `amount{currency,total}`, `returnurl` (required), `callbackUrl`, `preAuth`, `merchantPaymentId`, `language`, `description` (≤30), `expirationMinutes` | Hosted checkout: the human pays on TBC's page (`links[rel=approval_url]`) |
| Execute saved card | `POST /v1/tpay/payments/execution` with `recId`, `money{amount,currency}`, `preAuth`, `merchantPaymentId`, `extra` (≤25 ANSI) | Agent purchases on a card the user saved earlier (`saveCard: true`) |
| Payment details | `GET /v1/tpay/payments/{payId}` | Status after callback (never trust the callback body), polling fallback |
| Complete pre-auth | `POST /v1/tpay/payments/{payId}/completion` with `amount` | Capture after the merchant re-checks amount and order |
| Cancel / refund | `POST /v1/tpay/payments/{payId}/cancel` with `amount` | Refunds; releases a pre-authorization |

Statuses handled: `Created, Processing, Succeeded, Failed, Expired, WaitingConfirm, CancelPaymentProcessing, PaymentCompletionProcessing, Returned, PartialReturned`. Decline reasons use TBC's `resultCode` values (`decline_not_sufficient_funds`, `decline_expired_card`, …) with the Georgian texts from the *Result Code* page.

Flow in this project: the **merchant** holds the TBC credentials (it is the TBC merchant). The user's control plane sends it a signed **cart mandate**; only then does the merchant create or execute the payment (`preAuth: true`). On callback, it re-queries `GET /payments/{payId}`, checks the amount, calls `/completion`, and only then marks the order paid.

## Switching to the real API

```bash
TBC_MODE=live
TBC_API_KEY=...          # developer app key (developers.tbcbank.ge → app with the E-commerce product)
TBC_CLIENT_ID=...        # from ecom.tbcpayments.ge → Website management
TBC_CLIENT_SECRET=...
# TBC_BASE_URL defaults to https://api.tbcbank.ge in live mode
```

The mock (`npm run mocktbc`, port 4002) implements the same endpoints, so nothing else changes.

## Facts from the docs that matter

- There is **no separate sandbox host** in the TPay docs: the base URL is `https://api.tbcbank.ge`. A new merchant is in a **test mode with a 100 GEL limit** (FAQ) until it asks to go live. Our demo carts are up to 150 GEL, so in live test mode keep carts ≤ 100 GEL (the mock can enforce it with `MOCK_TBC_TEST_LIMIT=100`).
- Callbacks are POSTed with `{"PaymentId": "..."}` from fixed TBC IP addresses, and the callback URL must be registered on the merchant dashboard. A merchant on `localhost` cannot receive them, so the merchant also **polls** `GET /payments/{payId}` while an order is awaiting payment.
- Saved-card payments (`saveCard`, `recId`, `/payments/execution`) must be **enabled for the merchant by the bank** (FAQ).

## TODO / ambiguities (left as mock until verified against a live merchant)

- **TODO:** the *API Overview* page lists completion and execution as `/payments/{payId}/completion` and `/payments/execution`, but the *API reference* (OpenAPI) uses `/v1/tpay/payments/...`. We follow the API reference. Verify with the first live call.
- **TODO:** the flow that obtains a `recId` (first hosted payment with `saveCard: true`, then reading `recurringCard.recId` from payment details) is not wired into the dashboard yet. In live mode, set the mandate's payment method to "hosted checkout" or paste a real `recId`.
- **TODO:** `initiator` for agent purchases: we omit it (customer-initiated, since the user authorized the mandate). Whether TBC treats agent purchases as merchant-initiated needs confirming with TBC.
- Callback authenticity: TBC documents source IPs, not a signature. We never trust the body and always re-query status.
