import { z } from "zod";
import type { OutputExecutor, OutputToolDefinition } from "../../execution-capabilities/outputs.js";
import type { SlackBotClient } from "./client.js";
import { toSlackMrkdwn } from "./mrkdwn.js";
import { SlackOutboundTextError, checkOutboundText } from "./outbound.js";

/**
 * Output type the workflow engine calls to post a notice as a new top-level message.
 *
 * The type is internal: no trigger grants it in `outputs`, and the model never
 * sees a tool for it.
 */
export const SLACK_NOTICE_NEW_THREAD_OUTPUT_TYPE = "slack.notice_new_thread";

const SlackNoticeNewThreadArgsSchema = z.object({ content: z.string().min(1) }).strict();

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
    },
    required: ["content"],
    additionalProperties: false,
  },
};

/**
 * Builds the `notice_new_thread` executor.
 *
 * It posts in the run's own team and channel with no thread timestamp, and returns
 * the new message timestamp so the engine can move the run into its thread.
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
    const sent = await options.client.sendMessage({
      organizationId: context.organizationId,
      teamId: context.teamId,
      channelId: context.channelId,
      content: toSlackMrkdwn(args.content),
    });
    if (sent?.ok === false) throw new Error(`Slack API ${sent.error ?? "unknown_error"}`);
    const ts = sent?.ts;
    if (typeof ts !== "string" || ts.length === 0) {
      throw new Error("Slack did not return the new message ts");
    }
    return ts;
  };
}
