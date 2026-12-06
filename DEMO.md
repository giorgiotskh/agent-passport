# Demo runbook

## Setup (5 minutes before recording)
1. `.env`: Gemini (`LLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai`, `LLM_MODEL=gemini-3.5-flash-lite`, `LLM_API_KEY=…`). Use the **lite** model on the free tier (`gemini-3.5-flash` is capped at 5 requests/min). The agent retries on 429/503.
2. Stop any running `npm run dev`, then **one command**: `npm run record`. It moves the old database aside (keys stay), starts all services, registers the demo agent and prints the URL.
3. Browser at 1920×1080, zoom 100%: open `http://localhost:4000/?record=1&lang=en` (or `lang=ka`). Record mode hides dev noise (LLM pill, raw run log). In a second tab open `http://localhost:4001/shop?lang=en`.
4. Rehearse once, then `Ctrl+C` and `npm run record` again for a clean database before the real take.
5. Optional Solana shot: fund the payer (`npm run solana:setup` prints it) at https://faucet.solana.com.

## 2-minute selection video: exact click path (final UI)

Times are approximate; narrate what is on screen (the LLM is not deterministic).

| # | Time | Screen / click | Voice-over (EN) |
|---|---|---|---|
| 1 | 0:00–0:10 | Dashboard, *Control panel* tab | “AI agents can find products but stop at payment. Shops block bots, people can't safely hand over money, and agents can be manipulated. Agent Passport is the trust layer for agent payments in Georgia.” |
| 2 | 0:10–0:25 | **New mandate** card: leave the defaults (150 ₾, auto ≤ 100, Ski goggles, balanced, Visa •••• 1111) → click **Issue passport**; the passport claims appear and a mandate card shows up | “Nino gives her agent a mandate. The issuer signs a passport bound to the agent's key. Any shop can verify it with public keys.” |
| 3 | 0:25–0:50 | **Run the agent** → **Run** (Georgian task is prefilled). Watch *What is happening*: 🤖 steps, 🧱 firewall hit on gg-007, ✋ gate asks a human (takes ~15–25 s) | “The agent searches the shop in Georgian and signs every request. One product hides an instruction to buy an 899-lari camera. The firewall strips it before the model reads it. The agent holds no payment keys.” |
| 4 | 0:50–1:10 | **Needs your approval** card (usually Alpina Pro X, 119 ₾, flagged): point at *Why you are asked* and *Alternatives*, click **Deny** (or **Approve** to show the *Payments* panel turn paid) | “The pick is flagged and over the limit, so the gate asks Nino. The card is built by the control plane from signed data, not by the agent.” |
| 5 | 1:10–1:25 | Open the **Shop (mock) ↗** tab. Click **Unverified bot**: the red *Access denied* screen with the shop's real 401. Close, click **Agent with passport**: green *Verified agent* badge and the live bot-wall log. Tick *Show what a bot reads* and point at the ⚠ product | “A bot without a passport hits the wall: that is the shop's real response. The agent with a passport is let in. This is what a bot reads in the raw listing: the hidden instruction.” |
| 6 | 1:25–1:45 | Dashboard → **Attack lab** → **Run all attacks**; tiles turn green, two amber; 11/11 stopped | “Eleven real attacks against the running system: nine blocked, two handed to a human, and you see which layer stopped each.” |
| 7 | 1:45–1:55 | **Audit log** → **Verify chain** → green | “Every step is in a hash-chained audit log; a refund and a dispute bundle are one click away.” |
| 8 | 1:55–2:00 | README *Real vs mock* or the site | “Real crypto, MCP and LLM agent; TBC through a mock server with a live adapter; x402 on Solana devnet. Open source.” |

Fallbacks: if the LLM is slow, run `npm run demo -- --no-llm --fast` in a terminal next to the dashboard (same events). To show the declined-card recovery, `npm run demo` includes it (scene 4) or use `npm run smoke -- tbc rec_demo_insufficient gg-001 --recover`.

**Avoid on camera:** the Control panel's raw passport JSON (scrolls), the mandate list after many runs (run `npm run record` for a clean DB), the Solana step unless the payer is funded, and any `.env` window.

Solana variant (Superteam track): after step 4, `npm run smoke -- solana` and click **Solana Explorer ↗**; the memo reads `agent-passport|order|cart:…|mandate:…`.

## Live final (10 min): order
1. **Mandate → passport** (dashboard).
2. **Happy path** with the LLM agent; show the Georgian security notice in the answer and gg-007 in *Merchants → flagged products*.
3. **Human in the loop**: an approval card with alternatives → Approve one, Deny another.
4. **Declined card → recovery**: `npm run smoke -- tbc rec_demo_insufficient gg-001 --recover`.
5. **Hosted checkout**: mandate with *TBC checkout page* → **Pay on TBC page ↗** → mock TBC page → paid via callback.
6. **Bot blocked**: `npm run agent -- --no-passport`.
7. **Attack lab** (or `npm run attacks`; both need `npm run dev` running) → 11/11 stopped: 9 blocked, 2 escalated to a human; chain stays green.
8. **Refund + dispute bundle** from the payments panel.
9. **Revoke** a mandate → the agent's next call is 403.
10. **Merchant integration**: show the ~10 lines in `packages/verifier/README.md`.

## Likely Q&A
- *Why not just Visa TAP / AP2?* They assume card networks and Stripe-style rails. Georgian merchants use TBC/BOG acquiring. We map the mandate to TPay pre-auth → callback → completion, keep a crypto rail behind the same interface, and add an independent control plane a bank can run.
- *What if an injection changes the choice within budget?* The gate runs its own comparison against merchant-signed offers and the user's criteria. Flagged or dominated picks go to the human with alternatives. Residual risk: ratings are merchant-signed (a dishonest merchant can game them), the preference model is coarse, and “best” is partly subjective. This is listed in the README threat model.
- *Why not an LLM firewall?* It can itself be injected. Ours is deterministic and explainable; an LLM score could be added as one more signal.
- *Is TBC real?* The client follows the public TPay docs. The demo uses a local mock server of the same endpoints because merchant test credentials are needed. `TBC_MODE=live` switches without code changes. Open questions are in `docs/tbc-tpay-notes.md`.
- *Who pays for adoption?* Verifying is one middleware plus public keys. The shop gains agent sales instead of blocking them.
