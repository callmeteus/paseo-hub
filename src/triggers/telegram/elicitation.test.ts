import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  telegramElicitationAction,
  telegramElicitationHtml,
  telegramElicitationKeyboard,
  telegramElicitationPlain,
} from "./elicitation.js";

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

  it("bolds the title and folds the command in an expandable quote", () => {
    const html = telegramElicitationHtml({
      title: "Restart the app?",
      body: "The service comes back up.",
      details: "uptime",
      detailsLabel: "Technical details",
    });
    assert.match(html, /^<b>Restart the app\?<\/b>/);
    assert.match(html, /The service comes back up/);
    assert.match(html, /<blockquote expandable>uptime<\/blockquote>/);
    const plain = telegramElicitationPlain({
      title: "Restart the app?",
      body: "The service comes back up.",
      details: "uptime",
      detailsLabel: "Technical details",
    });
    assert.match(plain, /```\nuptime\n```/);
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
