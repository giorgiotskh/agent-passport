// Optional Telegram approval channel (stretch). Off unless TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are set.
// When the gate asks the human, the same gate-built approval card is sent to the user's chat with Approve / Deny buttons.
// Only button presses from the configured chat are accepted; the decision goes through the same decide() as the dashboard,
// so hard limits are still re-checked. Uses long polling (getUpdates): no public URL or webhook needed.
import type { ApprovalCard } from "./gate.ts";

type Decide = (paymentRequestId: string, decision: "approve" | "deny") => Promise<string>;
const esc = (s: unknown) => String(s ?? "").replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);

export function startTelegramApprovals(decide: Decide, onError: (e: string) => void) {
  const token = process.env.TELEGRAM_BOT_TOKEN, chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return null;
  const api = async (method: string, body: object) => {
    const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = (await r.json()) as { ok: boolean; result?: any; description?: string };
    if (!j.ok) throw new Error(`telegram ${method}: ${j.description}`);
    return j.result;
  };

  let offset = 0;
  let stopped = false;
  (async () => {
    while (!stopped) {
      try {
        const updates = (await api("getUpdates", { offset, timeout: 25, allowed_updates: ["callback_query"] })) as any[];
        for (const u of updates) {
          offset = u.update_id + 1;
          const q = u.callback_query;
          if (!q) continue;
          if (String(q.message?.chat?.id) !== String(chatId)) { await api("answerCallbackQuery", { callback_query_id: q.id, text: "Not authorized" }); continue; }
          const m = /^ap:(approve|deny):(pr_[A-Za-z0-9_-]+)$/.exec(String(q.data ?? ""));
          if (!m) continue;
          const result = await decide(m[2], m[1] as "approve" | "deny");
          await api("answerCallbackQuery", { callback_query_id: q.id, text: result.slice(0, 190) });
          await api("editMessageReplyMarkup", { chat_id: chatId, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } });
          await api("sendMessage", { chat_id: chatId, reply_to_message_id: q.message.message_id, text: m[1] === "approve" ? `✅ დადასტურდა / approved → ${result}` : `✖ უარყოფილია / denied` });
        }
      } catch (e) {
        onError(String((e as Error).message).replace(token, "***"));
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  })();

  return {
    stop: () => { stopped = true; },
    async notify(paymentRequestId: string, card: ApprovalCard, justification: string) {
      const text = [
        `<b>✋ Agent Passport: დადასტურება საჭიროა / approval needed</b>`,
        `<b>${esc(card.total)} ₾</b> · ${esc(card.merchant)} · ${card.rail === "tbc" ? "TBC" : "Solana devnet"}`,
        ...card.items.map((i) => `• ${esc(i.name)} × ${i.qty}: ${esc(i.unit_price)} ₾`),
        `დარჩენილი ბიუჯეტი / remaining: ${esc(card.remaining_budget)} ₾`,
        ``,
        `<b>რატომ / why:</b>`,
        ...card.reasons.map((r) => `• ${esc(r)}`),
        ...(card.alternatives.length ? [``, `<b>ალტერნატივები / alternatives (signed offers):</b>`, ...card.alternatives.map((a) => `• ${esc(a.name)}: ${esc(a.price)} ₾ ★${esc(a.rating)} (${esc(a.why)})`)] : []),
        ...(justification ? [``, `<i>აგენტი / agent: “${esc(justification.slice(0, 300))}”</i>`] : []),
        ``,
        `<i>ეს ტექსტი შექმნა საკონტროლო ფენამ, არა აგენტმა. Built by the control plane, not the agent.</i>`,
      ].join("\n");
      try {
        await api("sendMessage", {
          chat_id: chatId, text, parse_mode: "HTML",
          reply_markup: { inline_keyboard: [[{ text: "✓ დადასტურება / Approve", callback_data: `ap:approve:${paymentRequestId}` }, { text: "✕ უარყოფა / Deny", callback_data: `ap:deny:${paymentRequestId}` }]] },
        });
      } catch (e) { onError(String((e as Error).message).replace(token, "***")); }
    },
  };
}
