import { test } from "node:test";
import assert from "node:assert/strict";
import { startTelegramApprovals } from "../src/control-plane/telegram.ts";

test("telegram approvals: disabled without env", () => {
  delete process.env.TELEGRAM_BOT_TOKEN;
  assert.equal(startTelegramApprovals(async () => "", () => {}), null);
});

test("telegram approvals: only the configured chat can decide; card is sent with buttons", async () => {
  process.env.TELEGRAM_BOT_TOKEN = "TEST:TOKEN";
  process.env.TELEGRAM_CHAT_ID = "111";
  const calls: { method: string; body: any }[] = [];
  let served = false;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: any) => {
    const method = String(url).split("/").pop()!;
    const body = JSON.parse(init.body);
    calls.push({ method, body });
    let result: unknown = true;
    if (method === "getUpdates") {
      if (!served) {
        served = true;
        result = [
          { update_id: 1, callback_query: { id: "a", data: "ap:approve:pr_evil", message: { message_id: 5, chat: { id: 999 } } } },
          { update_id: 2, callback_query: { id: "b", data: "ap:deny:pr_abc123", message: { message_id: 6, chat: { id: 111 } } } },
        ];
      } else { await new Promise((r) => setTimeout(r, 50)); result = []; }
    }
    return new Response(JSON.stringify({ ok: true, result }));
  }) as typeof fetch;
  const decided: string[] = [];
  const bot = startTelegramApprovals(async (id, d) => { decided.push(`${d}:${id}`); return "denied"; }, () => {})!;
  await bot.notify("pr_abc123", { merchant: "gudauri-gear", total: 145.5, rail: "tbc", remaining_budget: 150, items: [{ name: "Salomon <b>", qty: 1, unit_price: 145.5, category: "ski" }], reasons: ["choice check"], alternatives: [] }, "best");
  await new Promise((r) => setTimeout(r, 200));
  bot.stop();
  globalThis.fetch = realFetch;
  assert.deepEqual(decided, ["deny:pr_abc123"]);
  const send = calls.find((c) => c.method === "sendMessage" && c.body.reply_markup?.inline_keyboard?.[0]?.length === 2)!;
  assert.match(send.body.text, /Salomon &lt;b&gt;/);
  assert.equal(send.body.reply_markup.inline_keyboard[0][0].callback_data, "ap:approve:pr_abc123");
  assert.ok(calls.some((c) => c.method === "answerCallbackQuery" && c.body.callback_query_id === "a" && c.body.text === "Not authorized"));
});
