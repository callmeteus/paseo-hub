import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { z } from "zod";
import { intakeSlackEvent } from "./source/internal/intake.js";

const cardTs = "1795611989.216289";
const teamId = "T1";

const appThreadReply = {
  type: "event_callback",
  team_id: teamId,
  api_app_id: "A1",
  event_id: "Ev-reply",
  event_time: 1_795_612_980,
  event: {
    type: "message",
    user: "U1",
    bot_id: "B1",
    subtype: "bot_message",
    channel: "C1",
    channel_type: "channel",
    text: "A customer confirmed and closed the case",
    ts: "1795612980.000001",
    event_ts: "1795612980.000002",
    thread_ts: cardTs,
  },
};

const cardEdit = {
  type: "event_callback",
  team_id: teamId,
  api_app_id: "A1",
  event_id: "Ev-edit",
  event_time: 1_795_612_200,
  event: {
    type: "message",
    subtype: "message_changed",
    channel: "C1",
    channel_type: "channel",
    ts: "1795612200.000001",
    event_ts: "1795612200.000002",
    message: {
      type: "message",
      user: "U1",
      bot_id: "B1",
      text: "An agent changed the stage to Resolved and gave another answer",
      ts: cardTs,
      thread_ts: cardTs,
    },
  },
};

// The E7 Agent edits its alert card when someone clicks "Dar Ack": empty text,
// the whole card in attachment blocks.
const ackedAlertCardEdit = {
  type: "event_callback",
  team_id: teamId,
  api_app_id: "A1",
  event_id: "Ev-ack",
  event_time: 1_795_612_300,
  event: {
    type: "message",
    subtype: "message_changed",
    channel: "C1",
    channel_type: "channel",
    ts: "1795612300.000001",
    event_ts: "1795612300.000002",
    message: {
      type: "message",
      user: "U2",
      bot_id: "B2",
      text: "",
      ts: cardTs,
      attachments: [
        {
          color: "#d9534f",
          blocks: [
            {
              type: "section",
              text: {
                type: "mrkdwn",
                text: ":warning: *ALERTA - [LM/PDM] RAM da EC2 acima de 80%*",
              },
            },
            {
              type: "context",
              elements: [{ type: "mrkdwn", text: "✅ *Ack dado por Gio* em 21/12 09:12" }],
            },
          ],
        },
      ],
    },
  },
};

// The E7 rewrites a card that is still firing every five minutes. Once it has the
// ack, every rewrite keeps the line: only the clock changes.
const ackedCardRefresh = {
  ...ackedAlertCardEdit,
  event_id: "Ev-refresh",
  event: {
    ...ackedAlertCardEdit.event,
    ts: "1795612600.000001",
    event_ts: "1795612600.000002",
    message: {
      ...ackedAlertCardEdit.event.message,
      attachments: [
        {
          color: "#d9534f",
          blocks: [
            {
              type: "section",
              text: {
                type: "mrkdwn",
                text: ":warning: *ALERTA - [LM/PDM] RAM da EC2 acima de 80%*",
              },
            },
            { type: "context", elements: [{ type: "mrkdwn", text: "atualizado às 09:20" }] },
            {
              type: "context",
              elements: [{ type: "mrkdwn", text: "✅ *Ack dado por Gio* em 21/12 09:12" }],
            },
          ],
        },
      ],
    },
    previous_message: ackedAlertCardEdit.event.message,
  },
};

interface Accepted {
  source: string;
  payload: Record<string, unknown>;
}

async function capture(callback: unknown): Promise<Accepted[]> {
  const accepted: Accepted[] = [];
  await intakeSlackEvent(callback, "signature", new Set(), {
    appId: "A1",
    accept: (input) => {
      const payload = z.record(z.string(), z.unknown()).safeParse(input.payload);
      accepted.push({ source: input.source, payload: payload.success ? payload.data : {} });
      return Promise.resolve({ status: "accepted", receiptId: "r1", events: [] });
    },
  });
  return accepted;
}

describe("Slack thread signals", () => {
  it("keeps an app reply in a thread as an interruption signal", async () => {
    const accepted = await capture(appThreadReply);
    assert.equal(accepted.length, 1);
    assert.equal(accepted[0]?.source, "slack.thread_signal");
    assert.equal(accepted[0]?.payload["threadTs"], cardTs);
    assert.match(String(accepted[0]?.payload["text"]), /closed the case/u);
  });

  it("keeps an edited card as an interruption signal", async () => {
    const accepted = await capture(cardEdit);
    assert.equal(accepted.length, 1);
    assert.equal(accepted[0]?.source, "slack.thread_signal");
    assert.equal(accepted[0]?.payload["threadTs"], cardTs);
    assert.match(String(accepted[0]?.payload["text"]), /another answer/u);
  });

  it("reads the card in the attachment when an app edits it, so a filter sees the ack", async () => {
    const accepted = await capture(ackedAlertCardEdit);
    assert.equal(accepted.length, 1);
    assert.equal(accepted[0]?.source, "slack.thread_signal");
    assert.equal(accepted[0]?.payload["threadTs"], cardTs);
    assert.match(String(accepted[0]?.payload["text"]), /Ack dado por Gio/u);
    assert.match(String(accepted[0]?.payload["text"]), /RAM da EC2 acima de 80%/u);
  });

  it("keeps only the lines an edit added, so a rewrite of an acked card is not a new ack", async () => {
    const accepted = await capture(ackedCardRefresh);
    assert.equal(accepted.length, 1);
    assert.equal(accepted[0]?.payload["text"], "atualizado às 09:20");
  });
});
