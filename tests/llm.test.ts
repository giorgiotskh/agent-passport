import { test } from "node:test";
import assert from "node:assert/strict";
import { chat, retryDelaySeconds } from "../src/agent/agent.ts";

test("Gemini rate-limit hints and Retry-After are respected and bounded", () => {
  assert.equal(retryDelaySeconds("Please retry in 12.5s", 0), 13.5);
  assert.equal(retryDelaySeconds("busy", 2), 8);
  assert.equal(retryDelaySeconds("busy", 0, "15"), 16);
  assert.equal(retryDelaySeconds("retry in 900s", 0), 60);
});

test("an unresponsive LLM request aborts instead of leaving the agent running forever", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (_input, init) => new Promise<Response>((_resolve, reject) => {
    init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), {once: true});
  });
  const keepAlive = setTimeout(() => {}, 1000);
  try { await assert.rejects(chat([], [], 20), {name: "TimeoutError"}); }
  finally { clearTimeout(keepAlive); globalThis.fetch = original; }
});
