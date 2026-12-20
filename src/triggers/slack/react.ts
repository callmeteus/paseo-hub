import { z } from "zod";
import type {
  AllowedOutput,
  OutputExecutor,
  OutputToolDefinition,
} from "../../execution-capabilities/outputs.js";
import { noteSlackRunReacted } from "./last-reply.js";
import { SlackAgentOutcomeSchema, type SlackAgentOutcome } from "./agent-block.js";

const SlackEmojiNameSchema = z
  .string()
  .trim()
  .transform((value) => stripSlackEmojiColons(value))
  .pipe(z.string().regex(/^[a-z0-9_+-]{1,100}$/u));

const SlackReactArgsSchema = z
  .object({
    name: SlackEmojiNameSchema,
    ts: z
      .string()
      .regex(/^\d+\.\d+$/u)
      .optional(),
  })
  .strict();

/**
 * Reaction names that mean the work on this message is finished.
 * Adding one of them takes the eyes off, which is the "still working" mark.
 */
export const DONE_REACTION_NAMES: ReadonlySet<string> = new Set([
  "white_check_mark",
  "heavy_check_mark",
  "check",
]);

/**
 * Reactions that end the review of a message and take the eyes off. A check means it is
 * fine; warning means the review is over and the message needs attention. Only the
 * checks are kept by the closing cleanup: a warning is cleared with the other marks.
 */
export const EYES_CLOSING_REACTION_NAMES: ReadonlySet<string> = new Set([
  ...DONE_REACTION_NAMES,
  "warning",
  // A repeat of something already reviewed: the review is the earlier message.
  "arrows_counterclockwise",
]);

const SlackReactOutputContextSchema = z.object({
  organizationId: z.string().min(1),
  teamId: z.string().min(1),
  channelId: z.string().min(1),
  messageTs: z.string().min(1),
  threadTs: z.string().min(1).optional(),
});

/**
 * Tool the Slack agent calls when it wants to react.
 * Hub does not add an emoji unless this tool runs.
 */
export const reactOutputTool: OutputToolDefinition = {
  name: "react",
  description:
    "Adds one emoji reaction to a Slack message in this thread. Pass the emoji name without colons, such as eyes. Omit ts to react to the message that started this run. Pass ts only for that message or for the thread root. Adding white_check_mark, heavy_check_mark, check, warning, or arrows_counterclockwise also removes eyes from that same message: a check when it is fine, warning when the review is over and it needs attention, arrows_counterclockwise when it repeats something already reviewed. Hub does not add a reaction unless this tool is called.",
  inputSchema: {
    type: "object",
    properties: {
      name: {
        type: "string",
        minLength: 1,
        description: "Slack emoji name, without surrounding colons.",
      },
      ts: {
        type: "string",
        minLength: 1,
        description:
          "Slack ts of the message to react to. The triggering message, or the thread root. Omit for the triggering message.",
      },
    },
    required: ["name"],
    additionalProperties: false,
  },
};

/**
 * Adds the emoji the agent asked for on one message in this thread.
 *
 * @param options - Slack client that performs `reactions.add`
 * @returns Executor for the `slack.react` output
 */
export function createSlackReactExecutor(options: {
  client: {
    addReaction(input: SlackReactionInput): Promise<void>;
    removeReaction(input: SlackReactionInput): Promise<void>;
  };
}): OutputExecutor {
  return async function executeSlackReact(input) {
    const args = SlackReactArgsSchema.parse(input.args);
    const context = SlackReactOutputContextSchema.parse(input.outputContext);
    const target = {
      organizationId: context.organizationId,
      teamId: context.teamId,
      channelId: context.channelId,
      messageTs: reactionMessageTs(args.ts, context),
    };
    await options.client.addReaction({ ...target, name: args.name });
    noteSlackRunReacted(input.agentExecutionId);
    if (!EYES_CLOSING_REACTION_NAMES.has(args.name)) return;
    try {
      await options.client.removeReaction({ ...target, name: "eyes" });
    } catch (error) {
      // The message was never marked in progress. The finished reaction still stands.
      if (!isMissingReaction(error)) throw error;
    }
  };
}

/**
 * Grants `slack.react` once so a Slack run can react without a preset emoji.
 *
 * @param allowOutputs - Outputs already granted to the step
 * @returns The same list, plus `slack.react` when it was missing
 */
export function appendSlackReactGrant<Output extends { readonly type: string }>(
  allowOutputs: readonly Output[],
): readonly (Output | { type: "slack.react"; required: false })[] {
  if (allowOutputs.some((output) => output.type === "slack.react")) return allowOutputs;
  return [...allowOutputs, { type: "slack.react", required: false }];
}

/**
 * Grants `slack.react` when this launch is answering a Slack message.
 *
 * @param allowOutputs - Outputs stored on the launch
 * @param outputContext - Provider context for the triggering event
 * @returns Outputs the agent may call, including `slack.react` for Slack
 */
export function slackReactGrant(
  allowOutputs: readonly AllowedOutput[],
  outputContext: unknown,
): readonly AllowedOutput[] {
  if (!isSlackOutputContext(outputContext)) return allowOutputs;
  return appendSlackReactGrant(allowOutputs);
}

interface SlackReactionInput {
  organizationId: string;
  teamId: string;
  channelId: string;
  messageTs: string;
  name: string;
}

/**
 * Output type the workflow engine calls so a step can leave the reaction its
 * declared outcome stands for, without launching an agent.
 *
 * The type is internal: no trigger grants it in `outputs`, and the model never
 * sees a tool for it.
 */
export const SLACK_OUTCOME_REACTION_OUTPUT_TYPE = "slack.outcome_reaction";

const SlackOutcomeReactionArgsSchema = z
  .object({
    outcome: SlackAgentOutcomeSchema.optional(),
    /** Takes the working and failure marks off and adds none. Exclusive with `outcome`. */
    clear: z.literal(true).optional(),
    /** One emoji name per outcome. An outcome left out keeps the message untouchable. */
    marks: z.record(z.string().min(1), z.string().min(1)),
  })
  .strict();

/**
 * The internal tool description for the outcome reaction.
 *
 * The Hub calls this itself; a model never sees the tool.
 */
export const outcomeReactionOutputTool: OutputToolDefinition = {
  name: "outcome_reaction",
  description:
    "Hub-internal. Applies the emoji one workflow step declared for an outcome on the message that owns this run, and removes the other outcome marks the same step declared.",
  inputSchema: {
    type: "object",
    properties: {
      outcome: {
        type: "string",
        minLength: 1,
        description: "Outcome whose emoji this step leaves on the message.",
      },
      clear: {
        type: "boolean",
        description: "Takes the working and failure marks off the message and adds none.",
      },
      marks: {
        type: "object",
        description: "Emoji name per outcome.",
      },
    },
    required: ["marks"],
    additionalProperties: false,
  },
};

/**
 * Adds one reaction, ignoring the case where it is already there.
 *
 * Two boundaries can cover the same message, and a model may have reacted on its own
 * before the Hub did.
 *
 * @param client - Workspace bot
 * @param input - Reaction to add
 * @returns Nothing.
 */
export async function addReactionOnce(
  client: { addReaction(input: SlackReactionInput): Promise<void> },
  input: SlackReactionInput,
): Promise<void> {
  try {
    await client.addReaction(input);
  } catch (error) {
    if (!isDuplicateReaction(error)) throw error;
  }
}

/**
 * Removes one reaction, ignoring the case where it was never added.
 *
 * @param client - Workspace bot
 * @param input - Reaction to remove
 * @returns Nothing.
 */
export async function removeReactionIfPresent(
  client: { removeReaction(input: SlackReactionInput): Promise<void> },
  input: SlackReactionInput,
): Promise<void> {
  try {
    await client.removeReaction(input);
  } catch (error) {
    if (!isMissingReaction(error)) throw error;
  }
}

/**
 * Reactions that cannot stay on a message once this run closes.
 *
 * The working mark always goes away. Every closing reaction the trigger configured is
 * also a candidate for the mark an earlier run left behind, so a `pending` hourglass is
 * cleared when a later run resolves. A check mark added by a model that ended a turn it
 * did not finish cannot outlive an unresolved outcome either.
 *
 * @param input - Start mark, one reaction per declared outcome, and the mark this run adds
 * @returns Marks to remove from each message this run covers
 */
export function closingMarksToClear(input: {
  onStart?: string | undefined;
  outcomes: Readonly<Record<string, string | undefined>>;
  keep: string | undefined;
}): Set<string> {
  const marks = new Set(["eyes"]);
  if (input.onStart !== undefined) marks.add(input.onStart);
  for (const mark of Object.values(input.outcomes)) {
    if (mark !== undefined) marks.add(mark);
  }
  if (input.keep === undefined || !DONE_REACTION_NAMES.has(input.keep)) {
    for (const done of DONE_REACTION_NAMES) marks.add(done);
  }
  return marks;
}

/**
 * Removes every mark in the set except the one this run is adding.
 *
 * @param client - Workspace bot
 * @param target - Message and workspace the marks are on
 * @param marks - Reactions that cannot stay
 * @param keep - Reaction this run is about to add
 * @returns Nothing.
 */
export async function clearReactionMarks(
  client: { removeReaction(input: SlackReactionInput): Promise<void> },
  target: Omit<SlackReactionInput, "name">,
  marks: ReadonlySet<string>,
  keep: string | undefined,
): Promise<void> {
  for (const mark of marks) {
    if (mark === keep) continue;
    await removeReactionIfPresent(client, { ...target, name: mark });
  }
}

/**
 * Leaves the emoji the outcome stands for and takes the other outcome marks off.
 *
 * The marks are the same map `lifecycle_reactions.on_outcome` uses, so a thread
 * never shows two outcomes at once: the check mark cannot sit beside the hourglass,
 * the warning, or the working eyes another run left before.
 *
 * @param client - Workspace bot
 * @param target - Message and workspace the marks land on
 * @param outcome - Outcome this step stands for
 * @param marks - Emoji name per outcome
 * @returns Nothing.
 */
export async function applyOutcomeMarks(
  client: {
    addReaction(input: SlackReactionInput): Promise<void>;
    removeReaction(input: SlackReactionInput): Promise<void>;
  },
  target: Omit<SlackReactionInput, "name">,
  outcome: SlackAgentOutcome,
  marks: Readonly<Record<string, string>>,
): Promise<void> {
  const name = marks[outcome];

  // An outcome the step did not name leaves the message as it is. Silence is not a mark.
  if (name === undefined) return;

  const marksToClear = closingMarksToClear({ outcomes: marks, keep: name });
  await clearReactionMarks(client, target, marksToClear, name);
  await addReactionOnce(client, { ...target, name });
}

/**
 * Marks a clear step takes off: the working eyes and every outcome mark the step lists,
 * except the check marks.
 *
 * The check marks stay on purpose. A check is the one mark that means "someone finished
 * this", so a clear step removes the "still going" and "did not work" marks and leaves a
 * resolution that is already there.
 *
 * @param marks - Emoji name per outcome the step declared
 * @returns Reaction names to remove from the message
 */
export function clearableMarks(marks: Readonly<Record<string, string>>): Set<string> {
  const names = new Set(["eyes", ...Object.values(marks)]);
  for (const done of DONE_REACTION_NAMES) names.delete(done);
  return names;
}

/**
 * Applies the outcome marks on the thread root of this run.
 *
 * @param options - Slack client that performs the reaction calls
 * @returns Executor for the `slack.outcome_reaction` output
 */
export function createSlackOutcomeReactionExecutor(options: {
  client: {
    addReaction(input: SlackReactionInput): Promise<void>;
    removeReaction(input: SlackReactionInput): Promise<void>;
  };
}): OutputExecutor {
  return async function executeSlackOutcomeReaction(input) {
    const args = SlackOutcomeReactionArgsSchema.parse(input.args);
    const context = SlackReactOutputContextSchema.parse(input.outputContext);
    const target = {
      organizationId: context.organizationId,
      teamId: context.teamId,
      channelId: context.channelId,
      messageTs: context.threadTs ?? context.messageTs,
    };
    if (args.clear === true) {
      await clearReactionMarks(options.client, target, clearableMarks(args.marks), undefined);
      return;
    }
    if (args.outcome === undefined) throw new Error("outcome_reaction needs outcome or clear");
    await applyOutcomeMarks(options.client, target, args.outcome, args.marks);
  };
}

/**
 * True when Slack says this user has no such reaction on the message.
 *
 * @param error - Failure from `reactions.remove`
 * @returns Whether the reaction was already gone
 */
export function isMissingReaction(error: unknown): boolean {
  return error instanceof Error && error.message.includes("no_reaction");
}

/**
 * True when Slack says this user already reacted with that name.
 *
 * @param error - Failure from `reactions.add`
 * @returns Whether the reaction was already there
 */
export function isDuplicateReaction(error: unknown): boolean {
  return error instanceof Error && error.message.includes("already_reacted");
}

/**
 * The message this reaction lands on.
 *
 * The default is the message that started the run. A caller may also name the
 * thread root, which is the first message of a triage thread. Any other ts is
 * refused so a run cannot react outside that pair.
 *
 * @param requested - `ts` from the tool call, when the agent sent one
 * @param context - Channel message and thread root for this run
 * @returns The Slack ts `reactions.add` should use
 */
function reactionMessageTs(
  requested: string | undefined,
  context: { messageTs: string; threadTs?: string | undefined },
): string {
  if (requested === undefined || requested === context.messageTs) return context.messageTs;
  if (requested === context.threadTs) return requested;
  throw new Error("react ts must be the triggering message or the thread root");
}

/**
 * Drops the colon wrapper Slack shows in the composer (`:eyes:`).
 *
 * @param value - Emoji name from the tool argument
 * @returns The name Slack's `reactions.add` accepts
 */
function stripSlackEmojiColons(value: string): string {
  if (value.startsWith(":") && value.endsWith(":") && value.length > 2) {
    return value.slice(1, -1);
  }
  return value;
}

/**
 * True when the launch is a Slack thread reply target.
 *
 * @param value - Output context stored on the execution
 * @returns Whether `provider` is `slack`
 */
function isSlackOutputContext(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  if (!("provider" in value)) return false;
  return value.provider === "slack";
}
