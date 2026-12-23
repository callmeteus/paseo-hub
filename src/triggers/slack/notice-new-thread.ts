import { z } from "zod";
import type { OutputExecutor, OutputToolDefinition } from "../../execution-capabilities/outputs.js";
import { logger } from "../../logger.js";
import type { SlackBotClient, SlackMessageMetadata } from "./client.js";
import { toSlackMrkdwn } from "./mrkdwn.js";
import { SlackOutboundTextError, checkOutboundText } from "./outbound.js";

/**
 * Output type the workflow engine calls to post a notice as a new top-level message.
 *
 * The type is internal: no trigger grants it in `outputs`, and the model never
 * sees a tool for it.
 */
export const SLACK_NOTICE_NEW_THREAD_OUTPUT_TYPE = "slack.notice_new_thread";

const SLACK_NOTICE_EVENT_TYPE = "paseo_notice";
/** Searches start slightly before the run so Slack's timestamp clock can differ from Hub's. */
const SLACK_NOTICE_LOOKUP_MARGIN_MS = 60_000;

const SlackNoticeNewThreadArgsSchema = z
  .object({
    content: z.string().min(1),
    trigger_run_id: z.string().min(1),
    step_id: z.string().min(1),
    /** Slack timestamp to search for an earlier post from, normally the run's start. */
    oldest: z.string().regex(/^\d+\.\d+$/u),
  })
  .strict();

const SlackNoticeOutputContextSchema = z.object({
  organizationId: z.string().min(1),
  teamId: z.string().min(1),
  channelId: z.string().min(1),
  /** Locale of the trigger's system messages. Absent keeps only the always-on checks. */
  locale: z.string().min(1).optional(),
});

/**
 * The internal tool description for a notice that opens a new thread.
 *
 * The Hub calls this itself; a model never sees the tool.
 */
export const noticeNewThreadOutputTool: OutputToolDefinition = {
  name: "notice_new_thread",
  description:
    "Hub-internal. Posts a workflow notice as a new top-level message in the run's Slack channel and returns its ts.",
  inputSchema: {
    type: "object",
    properties: {
      content: { type: "string", minLength: 1 },
      trigger_run_id: { type: "string", minLength: 1 },
      step_id: { type: "string", minLength: 1 },
      oldest: { type: "string", minLength: 1 },
    },
    required: ["content", "trigger_run_id", "step_id", "oldest"],
    additionalProperties: false,
  },
};

/**
 * Slack timestamp from which a retried notice looks for its earlier post.
 *
 * @param createdAt - When the run started
 * @returns Slack `oldest` timestamp, a small margin before the run started
 */
export function slackNoticeOldestTs(createdAt: Date): string {
  const shifted = createdAt.getTime() - SLACK_NOTICE_LOOKUP_MARGIN_MS;
  const seconds = Math.floor(shifted / 1_000);
  const micros = (shifted - seconds * 1_000) * 1_000;
  return `${seconds}.${String(micros).padStart(6, "0")}`;
}

/**
 * Builds the `notice_new_thread` executor.
 *
 * It posts in the run's own team and channel with no thread timestamp, and returns
 * the new message timestamp so the engine can move the run into its thread.
 *
 * The post carries Slack metadata naming the run and step. Before posting, the
 * executor looks for an earlier post with the same metadata and reuses it, so a
 * retried wakeup never announces the same notice twice.
 *
 * @param options - Bot client that posts the message
 * @returns Executor for the `slack.notice_new_thread` output
 */
export function createSlackNoticeNewThreadExecutor(options: {
  client: SlackBotClient;
}): OutputExecutor {
  return async function executeSlackNoticeNewThread(input) {
    const args = SlackNoticeNewThreadArgsSchema.parse(input.args);
    const context = SlackNoticeOutputContextSchema.parse(input.outputContext);
    const checked = checkOutboundText(args.content, context.locale);
    if (!checked.ok) throw new SlackOutboundTextError(checked.reason);
    const metadata: SlackMessageMetadata = {
      event_type: SLACK_NOTICE_EVENT_TYPE,
      event_payload: {
        trigger_run_id: args.trigger_run_id,
        step_id: args.step_id,
      },
    };
    if (options.client.findMessageByMetadata !== undefined) {
      try {
        const existingTs = await options.client.findMessageByMetadata({
          organizationId: context.organizationId,
          teamId: context.teamId,
          channelId: context.channelId,
          oldest: args.oldest,
          metadata,
        });
        if (existingTs !== undefined) return existingTs;
      } catch (error) {
        logger.warn(
          {
            provider: "slack",
            operation: "slack.notice.lookup",
            teamId: context.teamId,
            channelId: context.channelId,
            triggerRunId: args.trigger_run_id,
            stepId: args.step_id,
            err: error,
          },
          "Slack notice history lookup failed; posting the notice anyway",
        );
      }
    }
    const sent = await options.client.sendMessage({
      organizationId: context.organizationId,
      teamId: context.teamId,
      channelId: context.channelId,
      content: toSlackMrkdwn(args.content),
      metadata,
    });
    if (sent?.ok === false) throw new Error(`Slack API ${sent.error ?? "unknown_error"}`);
    const ts = sent?.ts;
    if (typeof ts !== "string" || ts.length === 0) {
      throw new Error("Slack did not return the new message ts");
    }
    return ts;
  };
}
