import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  expandStoredSlackForwards,
  MAX_SLACK_FORWARD_DEPTH,
  readSlackMessageFiles,
  readSlackMessageText,
} from "./forwarded-message.js";

describe("readSlackMessageText", () => {
  it("keeps an acknowledgement that Slack stored only in the card blocks", () => {
    const text = readSlackMessageText({
      text: ":warning: ALERTA: [RDS] CPU do RDS acima de 90% (tsc-da-sorte)",
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: ":warning: *ALERTA:* CPU do RDS acima de 90%",
          },
        },
        {
          type: "context",
          elements: [
            {
              type: "mrkdwn",
              text: "✅ *Ack dado por <@U1>* (Leon) em 05/11 às 19:00",
            },
          ],
        },
      ],
    });

    assert.match(text, /ALERTA: \[RDS\] CPU do RDS acima de 90%/u);
    assert.match(text, /Ack dado por <@U1>/u);
  });

  it("reads the card an app posts as an attachment, and keeps a link preview out", () => {
    const text = readSlackMessageText({
      bot_id: "B09FFH52EBD",
      text: "",
      blocks: [
        {
          type: "actions",
          elements: [{ type: "button", text: { type: "plain_text", text: ":hand: Dar Ack" } }],
        },
      ],
      attachments: [
        {
          color: "#E01E5A",
          title: ":warning: ALERTA - [E7] Vários peers caindo do signal do Netbird",
          text: ":large_green_circle: *Ainda está ativo* · aberto desde 18/12 09:15 · repetido 4x\nPelo menos 5 peers saíram do signal do Netbird em 15 minutos.",
          fields: [{ title: "Host", value: "even-grafana" }],
          footer: "Grafana v12.4.16 às 19:07  •  PXG-4925",
          fallback: "ALERTA - [E7] Vários peers caindo do signal do Netbird",
        },
        {
          from_url: "https://grafana.svs.e7.dev/d/even-platform-metrics",
          title: "Grafana",
          text: "preview do painel",
        },
      ],
    });

    assert.match(text, /ALERTA - \[E7\] Vários peers caindo do signal do Netbird/u);
    assert.match(text, /aberto desde 18\/12 09:15 · repetido 4x/u);
    assert.match(text, /Host: even-grafana/u);
    assert.match(text, /PXG-4925/u);
    assert.doesNotMatch(text, /preview do painel/u);
  });

  it("does not repeat the acknowledgement when the app card already carries it", () => {
    const text = readSlackMessageText({
      bot_id: "B09FFH52EBD",
      text: "\u200b",
      blocks: [
        {
          type: "context",
          elements: [
            { type: "mrkdwn", text: ":white_check_mark: *Ack dado por <@U1>* em 18/12 às 19:05" },
          ],
        },
      ],
      attachments: [
        {
          text: ":white_check_mark: *ALERTA RESOLVIDO - [GFN] CPU da máquina do Grafana acima de 80%*\n:white_check_mark: *Ack dado por <@U1>* em 18/12 às 19:05",
          footer: "Grafana v12.4.16 às 19:09  •  PXG-BD7C",
        },
      ],
    });

    assert.match(text, /ALERTA RESOLVIDO/u);
    assert.equal(text.split("Ack dado por").length - 1, 1);
  });

  it("leaves a person's attachment out of the text", () => {
    const text = readSlackMessageText({
      user: "U1",
      text: "oi",
      attachments: [{ text: "anexo sem origem" }],
    });

    assert.equal(text, "oi");
  });

  it("reads a forward that only has Block Kit text", () => {
    const text = readSlackMessageText({
      text: "",
      attachments: [
        {
          is_msg_unfurl: true,
          author_name: "João",
          blocks: [
            {
              type: "rich_text",
              elements: [
                {
                  type: "rich_text_section",
                  elements: [{ type: "text", text: "Pessoal, boa tarde." }],
                },
              ],
            },
          ],
        },
      ],
    });

    assert.equal(text, "Encaminhada de João:\nPessoal, boa tarde.");
  });

  it("stops when a forward contains itself and when the chain is deeper than the cap", () => {
    const loop: Record<string, unknown> = {
      is_share: true,
      author_name: "Maria",
      text: "o problema",
      attachments: [],
    };
    loop["attachments"] = [loop];

    assert.equal(
      readSlackMessageText({ text: "", attachments: [loop] }),
      "Encaminhada de Maria:\no problema",
    );

    const text = readSlackMessageText({ text: "", attachments: [nestedShares(40)] });
    const layers = text.split("Encaminhada de A:").length - 1;
    assert.equal(layers, MAX_SLACK_FORWARD_DEPTH + 1);
  });

  it("reads a private forward from the channel the bot can open, and keeps the copy when it cannot", async () => {
    const calls: string[] = [];
    const expanded = await expandStoredSlackForwards(
      {
        lead: "",
        content: "Encaminhada de João:\nresumo",
        forwards: [{ channelId: "C0BA6DKUQJJ", messageTs: "1700000000.000020" }],
        attachments: [],
      },
      async (locator) => {
        calls.push(locator.channelId);

        if (locator.channelId === "C0BA6DKUQJJ") {
          return {
            text: "Pessoal, boa tarde.",
            attachments: [
              {
                is_share: true,
                author_name: "André",
                channel_id: "C09QAPR0VT7",
                ts: "1700000000.000010",
                text: "os títulos não foram liberados",
                files: [{ id: "F1", name: "planilha.png", mimetype: "image/png", size: 10 }],
              },
            ],
          };
        }

        return undefined;
      },
    );

    assert.equal(
      expanded.content,
      "Pessoal, boa tarde.\n\nEncaminhada de André:\nos títulos não foram liberados",
    );
    assert.deepEqual(
      expanded.files.map((file) => file.id),
      ["F1"],
    );
    assert.deepEqual(calls, ["C0BA6DKUQJJ", "C09QAPR0VT7"]);

    const closed = await expandStoredSlackForwards(
      {
        lead: "",
        content: "Encaminhada de André:\nos títulos",
        forwards: [{ channelId: "C09QAPR0VT7", messageTs: "1700000000.000010" }],
        attachments: [],
      },
      async () => undefined,
    );
    assert.equal(closed.content, "Encaminhada de André:\nos títulos");
    assert.deepEqual(closed.files, []);
  });

  it("does not collect a file that belongs to a link preview", () => {
    const files = readSlackMessageFiles({
      text: "oi",
      attachments: [
        {
          text: "preview",
          files: [{ id: "F-preview", name: "site.png" }],
        },
      ],
      files: [{ id: "F-own", name: "tela.png", size: 4 }],
    });

    assert.deepEqual(
      files.map((file) => file.id),
      ["F-own"],
    );
  });
});

/**
 * Builds a chain of forwarded messages.
 *
 * @param remaining - Layers still to add, including this one
 * @returns One Slack share attachment
 */
function nestedShares(remaining: number): Record<string, unknown> {
  const attachment: Record<string, unknown> = {
    is_share: true,
    author_name: "A",
    text: "layer",
  };

  if (remaining > 1) {
    attachment["attachments"] = [nestedShares(remaining - 1)];
  }

  return attachment;
}
