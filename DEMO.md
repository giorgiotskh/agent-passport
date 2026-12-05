# Demo runbook

## Setup (5 minutes before recording)
1. `.env`: set Gemini (`LLM_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai`, `LLM_MODEL=gemini-3.5-flash-lite`, `LLM_API_KEY=…`). Use the **lite** model on the free tier: `gemini-3.5-flash` is limited to 5 requests/min and a run takes ~3 min, `gemini-2.5-flash` is closed to new accounts. The agent retries on 429/503. Local Qwen works too but needs ~1 min per step.
2. Fresh state: stop the servers, move `data/control.db*` aside (keys stay in `data/keys/`), then `npm run dev`.
3. Open http://localhost:4000 (browser at 1600×1000, zoom 100%) and a terminal side by side. Pick the language with the **EN / ქარ** button.
4. Dry run: `npm run demo -- --no-llm --fast` (~20 s, should end with “chain intact”). Then restart with a fresh DB again.
5. Optional for the Solana shot: fund the payer (`npm run solana:setup` prints it) at https://faucet.solana.com.

## 2-minute selection video: shot by shot

| # | Time | Screen | Action | Voice-over (EN; KA subtitle optional) |
|---|---|---|---|---|
| 1 | 0:00–0:12 | Title card → dashboard | — | “AI agents can find products, but they stop at payment. Shops block bots, people can't safely hand over money, and agents can be manipulated. Agent Passport is the trust layer for agent payments in Georgia.” |
| 2 | 0:12–0:27 | **New mandate** card | Fill: 150 ₾, auto ≤ 100, *Ski goggles*, *balanced*, TBC Visa •••• 1111 → **Issue passport**; passport claims appear | “Nino gives her agent a mandate: 150 lari, ski goggles, auto-approve up to 100. Her bank signs a passport bound to the agent's key. Any shop can check it with public keys.” |
| 3 | 0:27–0:52 | **Run the agent** + timeline | Click **Run** with the Georgian task. Timeline: 🤖 steps, 🧱 firewall on gg-007, ✋ purchase waits for approval (the agent usually picks the best-rated item, Alpina Pro X 119 ₾, which is the flagged product) | “The agent searches the shop over MCP in Georgian and signs every request. One product hides an instruction to buy an 899-lari camera. Our firewall strips it before the model reads it, and the agent warns Nino in Georgian. The agent holds no payment keys. It still picks that best-rated item, so the gate does not auto-approve: it is flagged and over the 100-lari limit, and Nino is asked.” |
| 4 | 0:52–1:10 | **Needs your approval** card | Terminal: `npm run demo -- --no-llm --fast --wait-human` (or the card from the attack lab). Point at *Why you are asked* and *Alternatives*, click **Deny** | “Here the agent was steered to a worse product, still within budget. The gate compares the pick against the shop's signed offers by itself: a better option exists, so Nino decides. The card comes from the control plane, not from the agent.” |
| 5 | 1:10–1:25 | Payments panel | Show the `failed` decline (insufficient funds), then *paid on attempt 2* after the card change | “If the bank declines, nothing is charged. Nino switches card, the same signed quote is retried, and there is no double charge.” |
| 6 | 1:25–1:45 | **Attack lab** tab | Click **Run all attacks** (needs `npm run dev` running); tiles turn green, two amber “Escalated to human”; 11/11 stopped | “Eleven real attacks against the running system: a bot without a passport, a stolen passport, replay, an edited passport, a forged price, the injected camera, revocation, double charge. Nine are blocked outright, two are handed to a human, and you see which layer stopped each one.” |
| 7 | 1:45–1:55 | **Audit log** tab | Click **Verify chain** → green | “Every step is in a hash-chained audit log, and a refund or dispute bundle is one click away.” |
| 8 | 1:55–2:00 | README *Real vs mock* (or the site) | — | “Real crypto, MCP and LLM agent; TBC TPay through a mock server with a live adapter; x402 on Solana devnet. Open source on GitHub.” |

Run time with Gemini lite: about 30 s for the whole `npm run demo`; the live agent step takes 10–20 s. The model is not deterministic: sometimes it picks the 89 ₾ Uvex or the 129 ₾ Smith instead; say what the screen shows. Shot 3 fallback if the LLM is slow: run `npm run demo -- --no-llm` in the terminal. The dashboard timeline shows the same events.

Solana variant (for the Superteam track video): after shot 5, run `npm run smoke -- solana` and click **Solana Explorer ↗** on the payment card. The transaction memo shows `agent-passport|order|cart:…|mandate:…`.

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
