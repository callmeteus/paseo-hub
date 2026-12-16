import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { toSlackMrkdwn } from "./mrkdwn.js";

describe("toSlackMrkdwn", () => {
  it("converts markdown bold to Slack bold", () => {
    assert.equal(toSlackMrkdwn("**Publicar**"), "*Publicar*");
    assert.equal(toSlackMrkdwn("__Mania Cap__"), "*Mania Cap*");
    assert.equal(
      toSlackMrkdwn("O botão **Publicar** no detalhe…"),
      "O botão *Publicar* no detalhe…",
    );
  });

  it("converts markdown strike", () => {
    assert.equal(toSlackMrkdwn("~~old~~"), "~old~");
  });

  it("converts markdown links but leaves bare URLs", () => {
    assert.equal(
      toSlackMrkdwn("See [docs](https://example.com/docs) now."),
      "See <https://example.com/docs|docs> now.",
    );
    assert.equal(
      toSlackMrkdwn("Open https://example.com/path next."),
      "Open https://example.com/path next.",
    );
  });

  it("converts headings and list lines", () => {
    assert.equal(toSlackMrkdwn("# Title"), "*Title*");
    assert.equal(toSlackMrkdwn("## Section"), "*Section*");
    assert.equal(toSlackMrkdwn("- item"), "• item");
    assert.equal(toSlackMrkdwn("* item"), "• item");
    assert.equal(toSlackMrkdwn("  - nested"), "  • nested");
  });

  it("turns remaining single-asterisk emphasis into italic after markdown bold", () => {
    assert.equal(toSlackMrkdwn("**Mania Cap** and *soon*"), "*Mania Cap* and _soon_");
  });

  it("leaves Slack-native single-asterisk bold when there is no markdown bold", () => {
    assert.equal(toSlackMrkdwn("*already slack*"), "*already slack*");
  });

  it("preserves inline code and fenced code blocks", () => {
    assert.equal(toSlackMrkdwn("Use `**not bold**` here."), "Use `**not bold**` here.");
    assert.equal(
      toSlackMrkdwn("```\n**not bold**\n- not a list\n```"),
      "```\n**not bold**\n- not a list\n```",
    );
    assert.equal(toSlackMrkdwn("Before ```**x**``` after **y**"), "Before ```**x**``` after *y*");
  });

  it("preserves Slack mentions, channels, subteams, and mrkdwn links", () => {
    const mention = "Hi <@U094VQCSK53|Gio> in <#C0123ABCD|general> for <!subteam^S1234|@sre>";
    const link = "Docs <https://example.com|Example> end.";
    assert.equal(toSlackMrkdwn(mention), mention);
    assert.equal(toSlackMrkdwn(link), link);
    assert.equal(
      toSlackMrkdwn("**hi** <@U094VQCSK53> <https://x.com|x>"),
      "*hi* <@U094VQCSK53> <https://x.com|x>",
    );
  });
});
