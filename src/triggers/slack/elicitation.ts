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
const DETAILS_ACTION = "paseo_elicit_details";
/** Slack rejects a section longer than this. */
const SECTION_LIMIT = 2_900;

export interface SlackElicitationAction {
  requestId: string;
  decision: "allow" | "decline" | "details";
}

/** Reads a block action that belongs to an elicitation card. */
export function slackElicitationAction(action: {
  action_id: string;
  value?: string | undefined;
}): SlackElicitationAction | undefined {
  if (
    action.action_id !== ALLOW_ACTION &&
    action.action_id !== DECLINE_ACTION &&
    action.action_id !== DETAILS_ACTION
  )
    return undefined;
  const requestId = action.value;
  if (requestId === undefined || requestId.length === 0) return undefined;
  let decision: SlackElicitationAction["decision"] = "details";
  if (action.action_id === ALLOW_ACTION) decision = "allow";
  else if (action.action_id === DECLINE_ACTION) decision = "decline";
  return { requestId, decision };
}

/**
 * The blocks a person sees.
 *
 * The title is the first line, in bold. The command stays behind the details
 * button until that button is pressed. Allow and decline stay on the card.
 */
export function slackElicitationBlocks(
  input: Pick<
    ElicitationCardInput,
    | "title"
    | "body"
    | "details"
    | "detailsLabel"
    | "showDetailsLabel"
    | "hideDetailsLabel"
    | "allowLabel"
    | "declineLabel"
    | "requestId"
    | "expanded"
  >,
): Record<string, unknown>[] {
  const blocks: Record<string, unknown>[] = [
    {
      type: "section",
      text: { type: "mrkdwn", text: truncate(visibleLead(input)) },
    },
  ];
  if (input.expanded === true && input.details.length > 0) {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: truncate(`*${escapeMrkdwn(input.detailsLabel)}*\n${escapeMrkdwn(input.details)}`),
      },
    });
  }
  const elements: Record<string, unknown>[] = [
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
  ];
  if (input.details.length > 0) {
    elements.push({
      type: "button",
      action_id: DETAILS_ACTION,
      text: {
        type: "plain_text",
        text: input.expanded === true ? input.hideDetailsLabel : input.showDetailsLabel,
      },
      value: input.requestId,
    });
  }
  blocks.push({
    type: "actions",
    block_id: "paseo_elicitation",
    elements,
  });
  return blocks;
}

/** Replaces the buttons with the outcome line, keeping the lay summary above it. */
export function slackSettledBlocks(
  input: Pick<ElicitationCardInput, "title" | "body">,
  line: string,
): Record<string, unknown>[] {
  return [
    { type: "section", text: { type: "mrkdwn", text: truncate(visibleLead(input)) } },
    {
      type: "context",
      elements: [{ type: "mrkdwn", text: line.length > 0 ? line : " " }],
    },
  ];
}

function visibleLead(input: { title: string; body: string }): string {
  const title = `*${escapeMrkdwn(input.title)}*`;
  return input.body.length > 0 ? `${title}\n${escapeMrkdwn(input.body)}` : title;
}

function escapeMrkdwn(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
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
    title: string;
    body: string;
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
    blocks: slackSettledBlocks(input, input.line),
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
