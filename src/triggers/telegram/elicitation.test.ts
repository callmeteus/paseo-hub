import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { telegramElicitationAction, telegramElicitationKeyboard } from "./elicitation.js";

describe("Telegram elicitation cards", () => {
  it("keeps the callback data short enough for Telegram", () => {
    const requestId = "0b0f6c2e-5f18-4e2b-9f8e-0b7f0d6a1c33";
    const keyboard = telegramElicitationKeyboard({
      allowLabel: "Liberar",
      declineLabel: "Recusar",
      requestId,
    });
    for (const button of keyboard.inline_keyboard[0] ?? [])
      assert.ok(button.callback_data.length <= 64);
  });

  it("reads a tap back to its request and decision", () => {
    assert.deepEqual(telegramElicitationAction("elicit:allow:req-1"), {
      requestId: "req-1",
      decision: "allow",
    });
    assert.deepEqual(telegramElicitationAction("elicit:decline:req-1"), {
      requestId: "req-1",
      decision: "decline",
    });
    assert.equal(telegramElicitationAction("ship"), undefined);
  });
});
