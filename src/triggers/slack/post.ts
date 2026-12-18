import { z } from "zod";
import type { OutputExecutor, OutputToolDefinition } from "../../execution-capabilities/outputs.js";
import type { SlackBotClient } from "./client.js";
import { toSlackMrkdwn } from "./mrkdwn.js";
import { SlackOutboundTextError, checkOutboundText } from "./outbound.js";

export { SLACK_POST_OUTPUT_TYPE } from "./post-destination.js";

/** Slack message timestamp, as `chat.postMessage` returns it. */
const SLACK_TS = /^\d+\.\d+$/u;

const SlackPostArgsSchema = z
  .object({
    content: z.string().min(1),
    thread_ts: z.string().regex(SLACK_TS).optional(),
  })
  .strict();

export const slackPostTool: OutputToolDefinition = {
  name: "post",
  description:
    "Posts a message to the Slack channel this trigger configured. Without thread_ts it posts a new message in the channel and returns its ts. Pass that ts as thread_ts to post in its thread; no other thread is accepted",
  inputSchema: {
    type: "object",
    properties: {
      content: { type: "string", minLength: 1 },
      thread_ts: { type: "string", pattern: "^\\d+\\.\\d+$" },
    },
    required: ["content"],
    additionalProperties: false,
  },
};

/**
 * A `post` the model has to change, such as a thread it did not start.
 *
 * The capability server returns the message as the tool error.
 */
export class SlackPostRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SlackPostRefusal";
  }
}

/** Finds the Slack workspace behind a connection slug of one organization. */
export type SlackPostConnectionLookup = (
  organizationId: string,
  slug: string,
) => Promise<{ teamId: string } | undefined>;

/**
 * Messages each execution posted, so `thread_ts` can only name one of them.
 *
 * It lives in memory, like the last reply: a Hub restart in the middle of a run forgets it, and
 * the agent can still post top-level messages. The oldest executions are dropped past the cap,
 * since a run that is not Slack-triggered has no close hook that would clear its entry.
 */
const postedByExecution = new Map<string, Set<string>>();
const MAX_TRACKED_EXECUTIONS = 1000;

function rememberPost(executionId: string, ts: string): void {
  const posted = postedByExecution.get(executionId) ?? new Set<string>();
  posted.add(ts);
  postedByExecution.delete(executionId);
  postedByExecution.set(executionId, posted);
  while (postedByExecution.size > MAX_TRACKED_EXECUTIONS) {
    const oldest = postedByExecution.keys().next().value;
    if (oldest === undefined) break;
    postedByExecution.delete(oldest);
  }
}

/** Clears every record. Tests call this so one case cannot see another case's posts. */
export function resetSlackPostsForTests(): void {
  postedByExecution.clear();
}

/**
 * Builds the `post` executor.
 *
 * The connection and the channel come from the grant the trigger author wrote, never from the
 * model or the triggering event, so a schedule or a webhook can post to Slack. The text gets the
 * checks every Slack reply gets with no trigger locale: a link outside the attachment directory,
 * an invalid mention, or a raw Slack id is sent back to the model to rewrite.
 *
 * @param options - Bot client that posts, and the lookup from slug to workspace
 * @returns The executor
 */
export function createSlackPostExecutor(options: {
  client: SlackBotClient;
  findConnection: SlackPostConnectionLookup;
}): OutputExecutor {
  return async function executeSlackPost(input) {
    const args = SlackPostArgsSchema.parse(input.args);
    const connection = input.declaration?.connection;
    const channelId = input.declaration?.channel;
    if (connection === undefined || channelId === undefined) {
      throw new Error("slack.post grant has no connection or channel");
    }
    if (input.organizationId === undefined) {
      throw new Error("slack.post needs the organization of the execution");
    }
    if (
      args.thread_ts !== undefined &&
      postedByExecution.get(input.agentExecutionId)?.has(args.thread_ts) !== true
    ) {
      throw new SlackPostRefusal(
        "thread_ts must be the ts an earlier `post` without thread_ts returned in this execution. Post without thread_ts to start a new message.",
      );
    }
    const checked = checkOutboundText(args.content);
    if (!checked.ok) throw new SlackOutboundTextError(checked.reason);
    const workspace = await options.findConnection(input.organizationId, connection);
    if (workspace === undefined) {
      throw new Error(`Slack connection ${connection} is not connected to this organization`);
    }
    const sent = await options.client.sendMessage({
      organizationId: input.organizationId,
      teamId: workspace.teamId,
      channelId,
      ...(args.thread_ts === undefined ? {} : { threadTs: args.thread_ts }),
      content: toSlackMrkdwn(args.content),
    });
    if (sent?.ok === false) throw new Error(`Slack API ${sent.error ?? "unknown_error"}`);
    const ts = sent?.ts;
    if (args.thread_ts !== undefined) {
      return `Posted in thread ${args.thread_ts}.`;
    }
    if (typeof ts !== "string" || ts.length === 0) {
      return "Posted. Slack did not return the message ts, so this message cannot take thread replies.";
    }
    // Only a top-level message opens a thread. Slack threads a reply's reply under the root anyway.
    rememberPost(input.agentExecutionId, ts);
    return `Posted. ts: ${ts}. Pass it as thread_ts to post in this message's thread.`;
  };
}
