import type { SlackBotClient } from "./client.js";
import { reportFailure } from "../../failures/index.js";
import type {
  ElicitationCardInput,
  ElicitationCardPoster,
  ElicitationTarget,
} from "../../mcp/elicitation/index.js";

/**
 * MCP confirmation cards on Slack.
 *
 * This is the same shape as a choice card: a section with the facts, one
 * `actions` block with two buttons, and a context line once a person clicks.
 * The request id travels in the button value, so a click finds the open card
 * without a second lookup.
 */

const ALLOW_ACTION = "paseo_elicit_allow";
const DECLINE_ACTION = "paseo_elicit_decline";
/** Slack rejects a section longer than this. */
const SECTION_LIMIT = 2_900;

export interface SlackElicitationAction {
  requestId: string;
  decision: "allow" | "decline";
}

/** Reads a block action that belongs to an elicitation card. */
export function slackElicitationAction(action: {
  action_id: string;
  value?: string | undefined;
}): SlackElicitationAction | undefined {
  if (action.action_id !== ALLOW_ACTION && action.action_id !== DECLINE_ACTION) return undefined;
  const requestId = action.value;
  if (requestId === undefined || requestId.length === 0) return undefined;
  return { requestId, decision: action.action_id === ALLOW_ACTION ? "allow" : "decline" };
}

/** The blocks that carry the confirmation and its two buttons. */
export function slackElicitationBlocks(
  input: Pick<ElicitationCardInput, "text" | "allowLabel" | "declineLabel" | "requestId">,
): Record<string, unknown>[] {
  return [
    {
      type: "section",
      text: { type: "mrkdwn", text: truncate(input.text) },
    },
    {
      type: "actions",
      block_id: "paseo_elicitation",
      elements: [
        {
          type: "button",
          action_id: ALLOW_ACTION,
          text: { type: "plain_text", text: input.allowLabel },
          value: input.requestId,
          style: "primary",
        },
        {
          type: "button",
          action_id: DECLINE_ACTION,
          text: { type: "plain_text", text: input.declineLabel },
          value: input.requestId,
          style: "danger",
        },
      ],
    },
  ];
}

/** Replaces the buttons with the outcome line, keeping the facts above it. */
export function slackSettledBlocks(text: string, line: string): Record<string, unknown>[] {
  return [
    { type: "section", text: { type: "mrkdwn", text: truncate(text) } },
    {
      type: "context",
      elements: [{ type: "mrkdwn", text: line.length > 0 ? line : " " }],
    },
  ];
}

function truncate(text: string): string {
  return text.length <= SECTION_LIMIT ? text : `${text.slice(0, SECTION_LIMIT - 1)}…`;
}

function slackTarget(
  target: ElicitationTarget,
): target is Extract<ElicitationTarget, { provider: "slack" }> {
  return target.provider === "slack";
}

/** Draws the card with the workspace bot the Hub already uses. */
export function slackElicitationPoster(client: SlackBotClient): ElicitationCardPoster {
  return {
    async post(input) {
      if (!slackTarget(input.target)) return undefined;
      const result = await client.sendMessage({
        organizationId: input.target.organizationId,
        teamId: input.target.teamId,
        channelId: input.target.channelId,
        threadTs: input.target.threadTs,
        content: input.text,
        blocks: slackElicitationBlocks(input),
      });
      const messageTs = result?.ts;
      return typeof messageTs === "string" && messageTs.length > 0 ? { messageTs } : undefined;
    },
    async update(input) {
      if (!slackTarget(input.target)) return;
      await settleSlackElicitationCard(client, input);
    },
    async notice(input) {
      await noticeSlackElicitation(client, input);
    },
  };
}

/** Replaces the buttons of one card with the outcome line. */
export async function settleSlackElicitationCard(
  client: Pick<SlackBotClient, "updateMessage">,
  input: {
    target: ElicitationTarget;
    messageTs: string;
    text: string;
    line: string;
  },
): Promise<boolean> {
  if (!slackTarget(input.target)) return false;
  if (client.updateMessage === undefined) return false;
  const updated = await client.updateMessage({
    organizationId: input.target.organizationId,
    teamId: input.target.teamId,
    channelId: input.target.channelId,
    messageTs: input.messageTs,
    text: input.text,
    blocks: slackSettledBlocks(input.text, input.line),
  });
  if (!updated.ok) {
    reportFailure(
      new Error(updated.error ?? "slack update failed"),
      { operation: "slack.elicitation.update", component: "triggers", provider: "slack" },
      { scrubValues: [] },
    );
  }
  return updated.ok;
}

/** Tells one person they cannot answer this card, without touching it. */
export async function noticeSlackElicitation(
  client: SlackBotClient,
  input: { target: ElicitationTarget; userId: string; text: string },
): Promise<void> {
  if (!slackTarget(input.target)) return;
  if (client.postEphemeral === undefined) return;
  await client.postEphemeral({
    organizationId: input.target.organizationId,
    teamId: input.target.teamId,
    channelId: input.target.channelId,
    userId: input.userId,
    content: input.text,
  });
}
