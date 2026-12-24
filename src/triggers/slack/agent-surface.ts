import { z } from "zod";
import type { OutputExecutor, OutputToolDefinition } from "../../execution-capabilities/outputs.js";
import { reportFailure } from "../../failures/index.js";
import {
  AUTO_PROGRESS_ROW_ID,
  actionSummary,
  actionTitle,
  classifyAction,
  isHubSurfaceTool,
  sameAction,
  type ActionKind,
} from "./auto-progress.js";
import { logger } from "../../logger.js";
import {
  SlackAgentBlockSchema,
  SlackAgentOutcomeSchema,
  type SlackAgentAssistantText,
  type SlackAgentBlock,
  type SlackAgentOutcome,
  type SlackAgentOutputType,
} from "./agent-block.js";
import { SlackThreadGoneError } from "./client.js";
import type {
  SlackAgentSessionStatus,
  SlackApiResult,
  SlackBotClient,
  SlackStreamChunk,
  SlackStreamSource,
  SlackStreamTaskStatus,
} from "./client.js";
import { isSlackBlocksError, slackContentBlocks } from "./tables.js";
import {
  slackChoiceBlocks,
  slackFeedbackBlocks,
  SLACK_CHOICE_LIMIT,
  type SlackChoice,
} from "./feedback.js";
import {
  forgetSlackReplies,
  noteSlackRunReplied,
  resetSlackRepliesForTests,
  takeSlackReply,
} from "./last-reply.js";

/**
 * When the card is closed and a new one opened, so the stream never reaches Slack's limit.
 *
 * Slack finalizes a stream ten minutes after it starts and turns every row still in
 * `pending` or `in_progress` into `error`, which reads as a warning on a step that was fine.
 * Closing before that keeps the icon honest.
 */
const STREAM_ROTATE_AFTER_MS = 8 * 60 * 1000;
const PROCESSING_RENEW_AFTER_MS = 50 * 60 * 1000;
/**
 * How often the native "working" indicator is renewed while a run is in flight.
 *
 * Slack drops the indicator when nothing renews it, and a run can spend minutes reading
 * before its first surface output. The beat is what keeps the thread from looking dead.
 */
const PROCESSING_HEARTBEAT_MS = 60 * 1000;
/** At most one automatic progress append per stream inside this window. */
const AUTO_PROGRESS_MIN_INTERVAL_MS = 2_000;

const RUN_FALLBACK_ERRORS = new Set(["missing_scope", "feature_disabled", "not_authorized"]);
const TOOL_SOFT_ERRORS = new Set(["missing_scope", "feature_disabled", "not_agent_app"]);
const CLOSED_STREAM_ERRORS = new Set(["stopped_by_user", "message_not_in_streaming_state"]);

const HttpsUrlSchema = z.string().refine((value) => {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}, "Source URL must use https.");

/**
 * Words a caller may use for each stage status, mapped to the four statuses Slack knows.
 *
 * The follow script and the model send `pending`, `in_progress` and `complete`, but a
 * synonym is accepted instead of refused. Only `error` and `failed` draw the warning icon.
 */
const STAGE_STATUS_ALIASES: Readonly<Record<string, SlackStreamTaskStatus>> = {
  pending: "pending",
  queued: "pending",
  waiting: "pending",
  todo: "pending",
  "na fila": "pending",
  pendente: "pending",
  in_progress: "in_progress",
  "in-progress": "in_progress",
  inprogress: "in_progress",
  running: "in_progress",
  started: "in_progress",
  active: "in_progress",
  working: "in_progress",
  compilando: "in_progress",
  enviando: "in_progress",
  preparando: "in_progress",
  complete: "complete",
  completed: "complete",
  done: "complete",
  success: "complete",
  succeeded: "complete",
  concluido: "complete",
  concluído: "complete",
  error: "error",
  failed: "error",
  failure: "error",
};

/**
 * Reads the status of a stage call.
 *
 * A value outside the table is never an error: a warning icon claims a failure, and an
 * unknown word is not evidence of one. It becomes `pending` and is logged, so a caller that
 * drifts from the contract is found in the log instead of on a customer's card.
 *
 * @param value - Status the caller sent
 * @returns The Slack task status
 */
export function normalizeStageStatus(value: unknown): SlackStreamTaskStatus {
  const key = typeof value === "string" ? value.trim().toLowerCase() : "";
  const known = STAGE_STATUS_ALIASES[key];
  if (known !== undefined) return known;
  logger.warn(
    {
      operation: "slack.agent.stage.status",
      status: typeof value === "string" ? value : typeof value,
    },
    "Unknown stage status, drawn as pending",
  );
  return "pending";
}

const TaskIdSchema = z.string().min(1);
const TaskTitleSchema = z.string().min(1);
const StageArgsSchema = z
  .object({
    id: TaskIdSchema,
    title: TaskTitleSchema,
    status: z.unknown().transform(normalizeStageStatus),
    details: z.string().optional(),
    output: z.string().optional(),
    plan_title: z.string().min(1).optional(),
  })
  .strict();
const ToolArgsSchema = z
  .object({
    id: TaskIdSchema,
    title: TaskTitleSchema,
    status: z.enum(["in_progress", "complete", "error"]),
    details: z.string().optional(),
    output: z.string().optional(),
    sources: z
      .array(
        z
          .object({
            text: z.string().min(1),
            url: HttpsUrlSchema,
          })
          .strict(),
      )
      .max(50)
      .optional(),
  })
  .strict();
const SayArgsSchema = z.object({ text: z.string().min(1) }).strict();
const ChoiceArgsSchema = z
  .object({
    label: z.string().min(1).max(75),
    value: z.string().min(1).max(200).optional(),
    style: z.enum(["primary", "danger"]).optional(),
  })
  .strict();
const FinishArgsSchema = z
  .object({
    session: z.enum(["active", "suspended", "closed"]),
    text: z.string().min(1).optional(),
    choices: z.array(ChoiceArgsSchema).min(1).max(SLACK_CHOICE_LIMIT).optional(),
  })
  .strict();
const FailArgsSchema = z
  .object({
    id: TaskIdSchema.optional(),
    title: TaskTitleSchema.optional(),
    output: z.string().optional(),
    session: z.enum(["active", "suspended"]).optional(),
  })
  .strict();
const TitleArgsSchema = z.object({ title: z.string().min(1).max(200) }).strict();
const OutcomeArgsSchema = z.object({ outcome: SlackAgentOutcomeSchema }).strict();
const PromptItemSchema = z
  .object({
    title: z.string().min(1),
    message: z.string().min(1),
  })
  .strict();
const PromptsArgsSchema = z
  .object({
    title: z.string().min(1).optional(),
    items: z.array(PromptItemSchema).min(1).max(4),
  })
  .strict();

const ToolContextSchema = z.object({
  provider: z.literal("slack"),
  organizationId: z.string().min(1),
  teamId: z.string().min(1),
  channelId: z.string().min(1),
  threadTs: z.string().min(1),
  slackAgent: SlackAgentBlockSchema,
});

/**
 * A Slack answer the model can recover from. The capability server returns this text as the
 * tool error, and the run keeps going so the model can still call `reply`.
 */
export class SlackAgentSurfaceError extends Error {
  constructor(text: string) {
    super(text);
    this.name = "SlackAgentSurfaceError";
  }
}

export interface SlackAgentRunTarget {
  organizationId: string;
  teamId: string;
  channelId: string;
  threadTs: string;
  authorId?: string | undefined;
  block: SlackAgentBlock;
  /** Locale of the trigger's system sentences. Absent reads as English. */
  locale?: string | undefined;
}

interface SlackAgentApi {
  setAgentSessionStatus: NonNullable<SlackBotClient["setAgentSessionStatus"]>;
  renameAgentSession: NonNullable<SlackBotClient["renameAgentSession"]>;
  startAgentStream: NonNullable<SlackBotClient["startAgentStream"]>;
  appendAgentStream: NonNullable<SlackBotClient["appendAgentStream"]>;
  stopAgentStream: NonNullable<SlackBotClient["stopAgentStream"]>;
  setSuggestedPrompts: NonNullable<SlackBotClient["setSuggestedPrompts"]>;
  sendMessage: SlackBotClient["sendMessage"];
  /** Absent on a client that cannot edit a message. Choices then keep their own message. */
  updateMessage?: NonNullable<SlackBotClient["updateMessage"]>;
  /** Absent when the token cannot delete bot messages. Rotations then leave superseded cards. */
  deleteMessage?: NonNullable<SlackBotClient["deleteMessage"]>;
}

interface TaskState {
  id: string;
  title: string;
  status: SlackStreamTaskStatus;
  details?: string | undefined;
  output?: string | undefined;
  sources?: SlackStreamSource[] | undefined;
  /** Set when the Hub closed this row as failed because the run died, not the step. */
  failedByHub?: boolean | undefined;
}

interface ThreadBook {
  key: string;
  organizationId: string;
  teamId: string;
  channelId: string;
  threadTs: string;
  authorId: string | undefined;
  fallback: boolean;
  processingAt: number | undefined;
  heldSession: SlackAgentSessionStatus | undefined;
  agentClosed: boolean;
  codeChannelId: string | undefined;
  /** `missing_scope` or `not_agent_channel` already answered. The thread stream stays. */
  codeChannelSkipped: boolean;
  /** Renews the native indicator while a run is in flight. Absent when no run is open. */
  heartbeat: ReturnType<typeof setInterval> | undefined;
  /**
   * Whether the agent is working a turn right now.
   *
   * It is true from `beginSlackAgentRun` to the end of the run, and false while the agent
   * waits (a final reply, a question for a person, a wake). Only a working turn may show the
   * "working" status with its stop button; rows the deploy follow writes after the turn ended
   * must not bring it back. `undefined` means this process never saw the turn begin (the Hub
   * restarted mid-run), and it is treated as working.
   */
  turnActive: boolean | undefined;
  /**
   * The agent finished a turn while its run stays open for a follow-up. The next turn of the
   * same run puts the working status back; nothing else may.
   */
  idlePaused: boolean;
  /** The card the last run of this thread left, which the next run reopens. */
  lastStream: ExecutionStream | undefined;
}

interface ExecutionStream {
  executionId: string;
  threadKey: string;
  display: "plan" | "timeline";
  planTitle: string | undefined;
  ts: string | undefined;
  openedAt: number | undefined;
  /**
   * Closes this card before Slack's ten-minute limit even when no run is in flight.
   *
   * The thread heartbeat stops with the run, but the deploy follow keeps writing rows for
   * much longer, so the card needs its own clock.
   */
  rotateTimer: ReturnType<typeof setTimeout> | undefined;
  /** When the first card of this execution opened, for the minutes on the placeholder row. */
  firstOpenedAt: number | undefined;
  /**
   * What each row last looked like on a card of this execution, by row id.
   *
   * A finished row that the model or the mirror sends again, unchanged, is already on an
   * earlier card, so drawing it again would only open a card that repeats it.
   */
  drawn: Map<string, string>;
  tasks: Map<string, TaskState>;
  /** Task ids the model set with slack.agent.stage. The mirror does not overwrite them. */
  explicitTaskIds: Set<string>;
  /** Set once the model published a stage in this execution. The Hub then draws no row itself. */
  modelStaged: boolean;
  /** What this execution does with free assistant text, fixed when the stream is created. */
  assistantTextMode: SlackAgentAssistantText;
  /** Progress the Hub draws by itself from the agent stream. */
  progress: AutoProgress;
  /** Full assistant text already streamed, keyed by message id. */
  assistantText: Map<string, string>;
  /** Last message id that produced text. `all` uses it to separate two messages. */
  lastAssistantMessageId: string | undefined;
  /** Set once `final` streamed its message, so a later close does not repeat it. */
  finalAssistantSent: boolean;
}

/**
 * The single row the Hub keeps while the model has not published a stage of its own.
 *
 * The row names the kind of action the agent is on, grouping repeats, and carries no detail
 * until it closes, when it gets the total once. A tool of the Hub's own surface never counts,
 * and the row is closed, not removed, when the model publishes its first stage.
 */
interface AutoProgress {
  /** Call ids already counted, so a repeated report of the same call is not another action. */
  seen: Set<string>;
  /** Every action counted so far. */
  actions: number;
  /** The latest kind of action and how many of that kind came in a row. */
  latest: { action: ActionKind; run: number } | undefined;
  /** Locale the row was drawn in. A close from another path keeps it, so the language never flips. */
  locale: string | undefined;
  /** When the first action started. */
  since: number | undefined;
  /** Whether any action reported a real failure. */
  failed: boolean;
  /** Whether the row is on the card and still open. */
  open: boolean;
  /** Set once the row closed. A call after that does not reopen it, so its detail is final. */
  closed: boolean;
  pending: SlackStreamChunk[];
  timer: ReturnType<typeof setTimeout> | undefined;
  lastSentAt: number;
}

const threads = new Map<string, ThreadBook>();
const streams = new Map<string, ExecutionStream>();

/**
 * Whether this execution drew a card in its thread.
 *
 * @param executionId - Execution to ask about
 * @returns True once a card of the execution opened
 */
export function slackRunDrewCard(executionId: string): boolean {
  return streams.get(executionId)?.firstOpenedAt !== undefined;
}
const stoppedThreads = new Set<string>();
let boundClient: SlackBotClient | undefined;
let clock: () => number = () => Date.now();

export interface SlackAgentSessionStop {
  teamId: string;
  channelId: string;
  threadTs: string;
  executionIds: readonly string[];
}

let sessionStopHandler: ((stop: SlackAgentSessionStop) => Promise<void>) | undefined;

/**
 * Registers who cancels the Hub run when a person stops the Slack session.
 *
 * The surface only knows the thread. The app handler finds the execution and interrupts it.
 *
 * @param handler - Called after the stream is closed, including when no stream was open
 */
export function setSlackAgentSessionStopHandler(
  handler: ((stop: SlackAgentSessionStop) => Promise<void>) | undefined,
): void {
  sessionStopHandler = handler;
}

/**
 * Remembers the bot the intake path uses when Slack says the person stopped the session.
 *
 * @param client - Workspace bot created with the Slack registration
 */
export function bindSlackAgentClient(client: SlackBotClient): void {
  boundClient = client;
}

/** Clears the in-memory books. Tests call this so one case cannot see another case's stream. */
export function resetSlackAgentSurfaceForTests(): void {
  for (const book of threads.values()) stopProcessingHeartbeat(book);
  for (const stream of streams.values()) {
    if (stream.progress.timer !== undefined) clearTimeout(stream.progress.timer);
  }
  threads.clear();
  streams.clear();
  stoppedThreads.clear();
  resetSlackRepliesForTests();
  boundClient = undefined;
  sessionStopHandler = undefined;
  clock = () => Date.now();
}

/**
 * Replaces the clock used for the 9-minute stream rotation and the 50-minute session renewal.
 *
 * @param now - Milliseconds since the epoch
 */
export function setSlackAgentClockForTests(now: () => number): void {
  clock = now;
}

/**
 * Opens the agent session for a run that opted in.
 *
 * A missing scope, a disabled agent-tasks feature, or `not_authorized` marks the thread as
 * fallback. The caller then shows the legacy assistant status. Any other failure is reported
 * and the tools may still try the stream.
 *
 * A run that opens the session also carries the plan the thread already had, so the card it
 * publishes later shows the whole plan instead of starting from an empty list.
 *
 * @param client - Workspace bot
 * @param target - Channel, thread, and the block copied onto the run
 * @returns Whether the legacy status should take over
 */
export async function beginSlackAgentRun(
  client: SlackBotClient,
  target: SlackAgentRunTarget,
): Promise<"agent" | "fallback"> {
  // A stop ends the runs that were working when the person pressed it. A run that starts
  // afterwards in the same thread is a new request, so the stop must not refuse its card.
  stoppedThreads.delete(threadKey(target));
  const book = bookFor(target);
  if (book.fallback) return "fallback";
  // A wake or a resume starts a turn again, so the stop button comes back with it.
  book.turnActive = true;
  book.idlePaused = false;
  const api = agentApi(client);
  if (api === undefined) {
    book.fallback = true;
    return "fallback";
  }
  let result: SlackApiResult;
  try {
    result = await api.setAgentSessionStatus({
      organizationId: target.organizationId,
      teamId: target.teamId,
      channelId: target.channelId,
      threadTs: target.threadTs,
      status: "processing",
      ...(target.block.session_title === undefined ? {} : { title: target.block.session_title }),
    });
  } catch (error) {
    reportSlackFailure(error, "slack.agent.session.start", target);
    return "agent";
  }
  if (!result.ok) {
    if (result.error !== undefined && RUN_FALLBACK_ERRORS.has(result.error)) {
      book.fallback = true;
      return "fallback";
    }
    reportSlackFailure(
      new Error(`Slack API ${result.error ?? "unknown_error"}`),
      "slack.agent.session.start",
      target,
    );
    return "agent";
  }
  book.processingAt = clock();
  startProcessingHeartbeat(api, book, target);
  await sendConfiguredPrompts(api, target);
  return "agent";
}

/**
 * Whether the opening session call fell back to the legacy assistant status.
 *
 * @param target - Channel and thread of the run
 * @returns True when the new surface must not clear or replace that legacy status
 */
export function slackAgentRunFellBack(target: SlackAgentRunTarget): boolean {
  return threads.get(threadKey(target))?.fallback === true;
}

/**
 * Stops renewing the processing indicator before the provider closes the surface.
 *
 * A heartbeat tick can still be in flight when the execution record turns terminal.
 * Turning the turn off here keeps that tick from putting the stop button back.
 *
 * @param target - Channel and thread of the run that just ended
 */
export function preemptSlackAgentRunEnd(target: SlackAgentRunTarget | undefined): void {
  if (target === undefined) return;
  const book = threads.get(threadKey(target));
  if (book === undefined) return;
  book.turnActive = false;
  stopProcessingHeartbeat(book);
}

/**
 * Takes the working status and its stop button off when the agent ends a turn.
 *
 * A run with a follow-up window (`continuation`, `idle_timeout`) stays open after the agent
 * answers, sometimes for most of an hour. Nobody is working in that window, so the stop button
 * must not spin. The card stays open; the run's end still closes it.
 *
 * @param target - Channel and thread of the run whose agent went idle
 */
export async function pauseSlackAgentTurn(target: SlackAgentRunTarget | undefined): Promise<void> {
  if (target === undefined) return;
  const book = threads.get(threadKey(target));
  if (book === undefined || book.fallback || book.turnActive === false) return;
  book.turnActive = false;
  book.idlePaused = true;
  stopProcessingHeartbeat(book);
  const api = boundClient === undefined ? undefined : agentApi(boundClient);
  if (api === undefined) return;
  await settleIdleSession(api, book, target);
}

/**
 * Puts the working status back when the agent of a paused run starts another turn.
 *
 * @param target - Channel and thread of the run whose agent started working again
 */
export async function resumeSlackAgentTurn(target: SlackAgentRunTarget | undefined): Promise<void> {
  if (target === undefined) return;
  const book = threads.get(threadKey(target));
  if (book === undefined || !book.idlePaused || book.fallback) return;
  const api = boundClient === undefined ? undefined : agentApi(boundClient);
  book.idlePaused = false;
  book.turnActive = true;
  if (api === undefined) return;
  try {
    await refreshProcessing(api, book, target);
  } catch (error) {
    reportSlackFailure(error, "slack.agent.session.resume", target);
  }
  startProcessingHeartbeat(api, book, target);
}

/**
 * Run target for a Slack agent execution, when this execution carries the surface block.
 *
 * @param input - Trigger and output context stored on the execution
 */
export function slackAgentRunTargetFromContexts(input: {
  triggerContext: unknown;
  outputContext: unknown;
}): SlackAgentRunTarget | undefined {
  if (!isRecord(input.outputContext) || !isRecord(input.triggerContext)) return undefined;
  const event = input.triggerContext["event"];
  if (!isRecord(event)) return undefined;
  const slack = event["slack"];
  if (!isRecord(slack)) return undefined;
  const triggerMessage = slack["trigger_message"];
  if (!isRecord(triggerMessage)) return undefined;
  const author = triggerMessage["author"];
  const authorId = isRecord(author) && typeof author["id"] === "string" ? author["id"] : undefined;
  const runContext =
    "slackAgent" in input.outputContext ? input.outputContext : input.triggerContext["target"];
  if (!isRecord(runContext) || runContext["slackAgent"] === undefined) return undefined;
  const organizationId = runContext["organizationId"];
  const teamId = runContext["teamId"];
  const channelId = runContext["channelId"];
  const threadTs = runContext["threadTs"];
  const slackAgent = runContext["slackAgent"];
  if (
    typeof organizationId !== "string" ||
    typeof teamId !== "string" ||
    typeof channelId !== "string" ||
    typeof threadTs !== "string" ||
    !isRecord(slackAgent)
  ) {
    return undefined;
  }
  const parsed = SlackAgentBlockSchema.safeParse(slackAgent);
  if (!parsed.success) return undefined;
  return {
    organizationId,
    teamId,
    channelId,
    threadTs,
    authorId,
    block: parsed.data,
  };
}

/**
 * Closes the surface at the end of the run.
 *
 * Success leaves a session the model parked as `suspended` or `closed` alone. Failure marks
 * an in-progress task as `error` and returns the session to `active`. A failure here is thrown
 * so the caller can clear the legacy indicator when the new call could not.
 *
 * @param client - Workspace bot
 * @param target - Channel and thread of the run
 * @param kind - Whether the run succeeded or the work stopped with an error
 * @param failureReason - Plain sentence shown as the detail of every row the failure closes, so
 *   a warning on the card always says why. Ignored unless `kind` is `failure`
 */
export async function finishSlackAgentRun(
  client: SlackBotClient,
  target: SlackAgentRunTarget,
  kind: "success" | "failure",
  failureReason?: string,
): Promise<void> {
  const book = threads.get(threadKey(target));
  // The run is over, so a reply no finish consumed can never take the buttons now.
  forgetSlackReplies(threadKey(target));
  // Nothing may renew the indicator after this point either.
  stopProcessingHeartbeat(book);
  if (book !== undefined) {
    book.turnActive = false;
    book.idlePaused = false;
  }
  if (book?.fallback === true) {
    if (kind === "failure") throw new Error("Slack agent surface is unavailable");
    return;
  }
  const api = requireApi(client);
  const open = streamsFor(target);
  const summaryTs = open.find((stream) => stream.ts !== undefined)?.ts;
  try {
    if (kind === "success" && book?.agentClosed === true) {
      await finishHeldSession(api, target, open, book);
      return;
    }
    if (kind === "failure") {
      await finishFailedSession(api, target, open, book, failureReason);
      return;
    }
    await closeOpenStreams(api, target, open, "suspended");
    if (book !== undefined) {
      book.heldSession = "suspended";
      book.agentClosed = true;
    }
    forgetStreams(target);
  } finally {
    await archiveOpenedCodeChannel(client, target, book, summaryTs);
  }
}

/** Leaves a session the model already parked, and closes a stream that is still open. */
async function finishHeldSession(
  api: SlackAgentApi,
  target: SlackAgentRunTarget,
  open: readonly ExecutionStream[],
  book: ThreadBook,
): Promise<void> {
  const session =
    book.heldSession === "suspended" || book.heldSession === "closed" ? book.heldSession : "active";
  for (const stream of open) {
    if (stream.ts === undefined) continue;
    await closeStream(api, target, stream, session);
  }
  forgetStreams(target);
}

/** Marks in-progress tasks as failed and returns the session to active. */
async function finishFailedSession(
  api: SlackAgentApi,
  target: SlackAgentRunTarget,
  open: readonly ExecutionStream[],
  book: ThreadBook | undefined,
  failureReason: string | undefined,
): Promise<void> {
  for (const stream of open) await markInProgressFailed(api, target, stream, failureReason);
  await closeOpenStreams(api, target, open, "active");
  if (book !== undefined) {
    book.heldSession = "active";
    book.agentClosed = true;
  }
  forgetStreams(target);
}

/**
 * Closes every open stream with the given session, or sets the session when none is streaming.
 *
 * A stream that never opened only buffered a `final` message. That text is sent as a plain
 * message, so the run's last answer is not lost when the model did not call `slack_finish`.
 *
 * @returns Nothing
 */
async function closeOpenStreams(
  api: SlackAgentApi,
  target: SlackAgentRunTarget,
  open: readonly ExecutionStream[],
  session: SlackAgentSessionStatus,
): Promise<void> {
  let closed = false;
  let owed: string | undefined;
  for (const stream of open) {
    if (stream.ts === undefined) {
      // Nothing was ever streamed for this execution. Its answer still belongs in the thread.
      if (session !== "processing") owed = takeFinalAssistantText(stream) ?? owed;
      if (owed !== undefined) noteSlackRunReplied(stream.executionId);
      continue;
    }
    await closeStream(api, target, stream, session);
    closed = true;
  }
  if (owed !== undefined) {
    try {
      await api.sendMessage({
        organizationId: target.organizationId,
        teamId: target.teamId,
        channelId: target.channelId,
        threadTs: target.threadTs,
        content: owed,
      });
    } catch (error) {
      if (!(error instanceof SlackThreadGoneError)) throw error;
      reportSlackFailure(error, "slack.agent.close.thread_gone", target);
    }
  }
  if (!closed || session !== "processing") await setSession(api, target, session);
}

/**
 * Slack told us the person stopped the session.
 *
 * The stream closes and the session leaves `processing`. The registered handler then
 * cancels the Hub run. Later surface tools on this thread tell the model the person stopped.
 * A stream Slack has already closed answers `stopped_by_user` or `message_not_in_streaming_state`,
 * and that is the normal end.
 *
 * @param input - Channel and thread from `agent_session_stopped`
 */
export async function noteSlackAgentSessionStopped(input: {
  teamId: string;
  channelId: string;
  threadTs: string;
}): Promise<void> {
  const key = threadKey(input);
  stoppedThreads.add(key);
  const executionIds = [...streams.values()]
    .filter((stream) => stream.threadKey === key)
    .map((stream) => stream.executionId);
  try {
    await closeStoppedSlackSession(key);
  } finally {
    await notifySlackAgentSessionStopped({ ...input, executionIds });
  }
}

async function closeStoppedSlackSession(key: string): Promise<void> {
  const book = threads.get(key);
  const client = boundClient;
  if (book === undefined || client === undefined) return;
  const api = agentApi(client);
  if (api === undefined) return;
  // The person stopped the run, so the indicator must stay off.
  stopProcessingHeartbeat(book);
  book.turnActive = false;
  const target: SlackAgentRunTarget = {
    organizationId: book.organizationId,
    teamId: book.teamId,
    channelId: book.channelId,
    threadTs: book.threadTs,
    authorId: book.authorId,
    block: { display: "timeline" },
  };
  try {
    for (const stream of streams.values()) {
      if (stream.threadKey !== key || stream.ts === undefined) continue;
      const stopped = await api.stopAgentStream({
        organizationId: book.organizationId,
        teamId: book.teamId,
        channelId: book.channelId,
        streamTs: stream.ts,
        sessionStatus: "active",
      });
      stream.ts = undefined;
      if (!stopped.ok && !CLOSED_STREAM_ERRORS.has(stopped.error ?? "")) {
        logger.warn(
          {
            provider: "slack",
            operation: "slack.agent.session.stop",
            error: stopped.error,
          },
          "Slack agent stream did not close after the person stopped the session",
        );
      }
    }
    const status = await api.setAgentSessionStatus({
      organizationId: book.organizationId,
      teamId: book.teamId,
      channelId: book.channelId,
      threadTs: book.threadTs,
      status: "active",
    });
    if (!status.ok) {
      logger.warn(
        {
          provider: "slack",
          operation: "slack.agent.session.stop",
          error: status.error,
        },
        "Slack agent session stayed in its previous state after the person stopped it",
      );
    }
    book.heldSession = "active";
    book.agentClosed = true;
    forgetStreams(target);
  } catch (error) {
    reportSlackFailure(error, "slack.agent.session.stop", target);
  }
}

async function notifySlackAgentSessionStopped(stop: SlackAgentSessionStop): Promise<void> {
  const handler = sessionStopHandler;
  if (handler === undefined) return;
  try {
    await handler(stop);
  } catch (error) {
    reportFailure(
      error,
      {
        operation: "slack.agent.session.stop",
        component: "triggers",
        provider: "slack",
      },
      { diagnostic: { teamId: stop.teamId, channelId: stop.channelId } },
    );
  }
}

const objectSchema = {
  type: "object" as const,
  additionalProperties: false,
};

export const slackStageTool: OutputToolDefinition = {
  name: "slack_stage",
  description:
    "Shows one stage of the work in the Slack thread. Pass a stable id, a short title, and pending, in_progress, or complete. In a timeline, Slack hides a pending stage. Hub does not change that.",
  inputSchema: {
    ...objectSchema,
    properties: {
      id: {
        type: "string",
        minLength: 1,
        description: "Stable id for this stage.",
      },
      title: {
        type: "string",
        minLength: 1,
        description: "Stage title people will read.",
      },
      status: { type: "string", enum: ["pending", "in_progress", "complete"] },
      details: {
        type: "string",
        description: "Optional detail under the stage.",
      },
      output: {
        type: "string",
        description: "Optional result text for the stage.",
      },
      plan_title: {
        type: "string",
        minLength: 1,
        description: "When the display is a plan, replaces the plan title.",
      },
    },
    required: ["id", "title", "status"],
  },
};

export const slackToolTool: OutputToolDefinition = {
  name: "slack_tool",
  description:
    'Shows one action in the Slack thread, the way a tool call appears. The title is a sentence a person can read, such as "Checking the calendar", not a method name. Status is in_progress, complete, or error.',
  inputSchema: {
    ...objectSchema,
    properties: {
      id: {
        type: "string",
        minLength: 1,
        description: "Stable id for this action.",
      },
      title: {
        type: "string",
        minLength: 1,
        description: "What is happening, in plain language.",
      },
      status: { type: "string", enum: ["in_progress", "complete", "error"] },
      details: { type: "string" },
      output: { type: "string" },
      sources: {
        type: "array",
        maxItems: 50,
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            text: { type: "string", minLength: 1 },
            url: { type: "string", minLength: 1 },
          },
          required: ["text", "url"],
        },
      },
    },
    required: ["id", "title", "status"],
  },
};

export const slackSayTool: OutputToolDefinition = {
  name: "slack_say",
  description: "Appends markdown to the Slack message that is streaming this run's work.",
  inputSchema: {
    ...objectSchema,
    properties: { text: { type: "string", minLength: 1 } },
    required: ["text"],
  },
};

export const slackFinishTool: OutputToolDefinition = {
  name: "slack_finish",
  description:
    "Stops the streaming Slack message and sets the session to active, suspended, or closed. Suspended waits for the person. Closed ends the session without archiving the channel. Pass choices only when the person should pick one. Each choice is a button with the label you write. Omit choices and the card has no buttons.",
  inputSchema: {
    ...objectSchema,
    properties: {
      session: { type: "string", enum: ["active", "suspended", "closed"] },
      text: {
        type: "string",
        minLength: 1,
        description: "Optional final markdown.",
      },
      choices: {
        type: "array",
        minItems: 1,
        maxItems: SLACK_CHOICE_LIMIT,
        description:
          "Optional buttons on the finished card. The trigger has to have feedback turned on, and the session has to stay active or suspended.",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            label: { type: "string", minLength: 1, maxLength: 75 },
            value: {
              type: "string",
              minLength: 1,
              maxLength: 200,
              description: "Token the next turn receives. Defaults to the label.",
            },
            style: { type: "string", enum: ["primary", "danger"] },
          },
          required: ["label"],
        },
      },
    },
    required: ["session"],
  },
};

export const slackFailTool: OutputToolDefinition = {
  name: "slack_fail",
  description:
    "Marks the current Slack task as failed and leaves the session active, or suspended when the person has to decide. Defaults to active.",
  inputSchema: {
    ...objectSchema,
    properties: {
      id: { type: "string", minLength: 1 },
      title: { type: "string", minLength: 1 },
      output: { type: "string" },
      session: { type: "string", enum: ["active", "suspended"] },
    },
    required: [],
  },
};

export const slackTitleTool: OutputToolDefinition = {
  name: "slack_title",
  description: "Renames the Slack thread in the header and the thread list.",
  inputSchema: {
    ...objectSchema,
    properties: { title: { type: "string", minLength: 1, maxLength: 200 } },
    required: ["title"],
  },
};

export const slackPromptsTool: OutputToolDefinition = {
  name: "slack_prompts",
  description:
    "Replaces the suggested prompts at the top of the Slack Messages tab. Send one to four prompts, each with a title and the message Slack will send if the person picks it.",
  inputSchema: {
    ...objectSchema,
    properties: {
      title: {
        type: "string",
        minLength: 1,
        description: "Optional title of the prompt list.",
      },
      items: {
        type: "array",
        minItems: 1,
        maxItems: 4,
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            title: { type: "string", minLength: 1 },
            message: { type: "string", minLength: 1 },
          },
          required: ["title", "message"],
        },
      },
    },
    required: ["items"],
  },
};

export const slackOutcomeTool: OutputToolDefinition = {
  name: "slack_outcome",
  description:
    "Declares how this run ended. The Hub turns the outcome into the thread reaction, so it is the only way to say the request is done. resolved means the request is answered and the person needs nothing more. pending means the work continues later and nobody else has to act now. needs_human means someone else has to act. failed means the attempt failed. A run that declares nothing counts as pending, and no check mark is added on its own.",
  inputSchema: {
    ...objectSchema,
    properties: {
      outcome: {
        type: "string",
        enum: ["resolved", "pending", "needs_human", "failed"],
        description:
          "resolved when the request is answered, pending when it continues later, needs_human when someone else has to act, failed when the attempt failed.",
      },
    },
    required: ["outcome"],
  },
};

const TOOLS: Record<SlackAgentOutputType, OutputToolDefinition> = {
  "slack.agent.stage": slackStageTool,
  "slack.agent.tool": slackToolTool,
  "slack.agent.say": slackSayTool,
  "slack.agent.finish": slackFinishTool,
  "slack.agent.fail": slackFailTool,
  "slack.agent.outcome": slackOutcomeTool,
  "slack.agent.title": slackTitleTool,
  "slack.agent.prompts": slackPromptsTool,
};

/**
 * The tool definition for one surface output.
 *
 * @param type - Output type granted on the step
 * @returns The tool the model calls
 */
export function slackAgentTool(type: SlackAgentOutputType): OutputToolDefinition {
  return TOOLS[type];
}

/**
 * True when this launch opted into the Slack agent surface.
 *
 * @param outputContext - Output context on the launch
 * @returns Whether the seven tools should be offered
 */
export function slackAgentOutputAvailable(outputContext: unknown): boolean {
  return ToolContextSchema.safeParse(outputContext).success;
}

/**
 * Runs one surface tool against the Slack thread stored on the launch.
 *
 * @param client - Workspace bot
 * @param type - Which surface tool this call is
 * @param options - Where the declared outcome is kept until the execution closes
 * @returns The executor registered for that output
 */
export function createSlackAgentExecutor(
  client: SlackBotClient,
  type: SlackAgentOutputType,
  options: {
    recordOutcome: (executionId: string, outcome: SlackAgentOutcome) => Promise<void>;
  },
): OutputExecutor {
  return async function executeSlackAgent(input) {
    const context = ToolContextSchema.parse(input.outputContext);
    const target: SlackAgentRunTarget = {
      organizationId: context.organizationId,
      teamId: context.teamId,
      channelId: context.channelId,
      threadTs: context.threadTs,
      authorId: readAuthorId(input.triggerContext),
      block: context.slackAgent,
    };
    // The outcome is the one tool that works without the agent session: it records
    // what the run did, and the closing reaction reads it, so a card that fell back
    // to the legacy status still ends with the right reaction.
    if (type === "slack.agent.outcome") {
      const args = OutcomeArgsSchema.parse(input.args);
      await options.recordOutcome(input.agentExecutionId, args.outcome);
      return;
    }
    const book = assertRunnable(target);
    const api = requireApi(client);
    if (type === "slack.agent.stage") {
      await publishStage(
        api,
        book,
        target,
        input.agentExecutionId,
        StageArgsSchema.parse(input.args),
      );
      return;
    }
    if (type === "slack.agent.tool") {
      await publishTool(
        api,
        book,
        target,
        input.agentExecutionId,
        ToolArgsSchema.parse(input.args),
      );
      return;
    }
    if (type === "slack.agent.say") {
      await publishSay(api, book, target, input.agentExecutionId, SayArgsSchema.parse(input.args));
      return;
    }
    if (type === "slack.agent.finish") {
      await publishFinish(
        api,
        book,
        target,
        input.agentExecutionId,
        FinishArgsSchema.parse(input.args),
      );
      return;
    }
    if (type === "slack.agent.fail") {
      await publishFail(
        api,
        book,
        target,
        input.agentExecutionId,
        FailArgsSchema.parse(input.args),
      );
      return;
    }
    if (type === "slack.agent.title") {
      await publishTitle(api, target, TitleArgsSchema.parse(input.args));
      return;
    }
    await publishPrompts(api, target, PromptsArgsSchema.parse(input.args));
  };
}

async function publishStage(
  api: SlackAgentApi,
  book: ThreadBook,
  target: SlackAgentRunTarget,
  executionId: string,
  args: z.infer<typeof StageArgsSchema>,
): Promise<void> {
  const stream = executionStream(executionId, target);
  stream.explicitTaskIds.add(args.id);
  stream.modelStaged = true;
  // The model's stage takes over from the automatic row, which closes as done.
  closeAutoRow(api, book, target, stream);
  if (args.plan_title !== undefined && stream.display === "plan")
    stream.planTitle = args.plan_title;
  const task = rememberTask(stream, {
    id: args.id,
    title: args.title,
    status: args.status,
    details: args.details,
    output: args.output,
  });
  const chunks: SlackStreamChunk[] = [];
  if (args.plan_title !== undefined && stream.display === "plan") {
    chunks.push({ type: "plan_update", title: args.plan_title });
  }
  chunks.push(taskChunk(task));
  await deliver(api, book, target, stream, chunks);
}

async function publishTool(
  api: SlackAgentApi,
  book: ThreadBook,
  target: SlackAgentRunTarget,
  executionId: string,
  args: z.infer<typeof ToolArgsSchema>,
): Promise<void> {
  const stream = executionStream(executionId, target);
  const sources = args.sources?.map((source) => ({
    type: "url" as const,
    text: source.text,
    url: source.url,
  }));
  const task = rememberTask(stream, {
    id: args.id,
    title: args.title,
    status: args.status,
    details: args.details,
    output: args.output,
    sources,
  });
  await deliver(api, book, target, stream, [taskChunk(task)]);
}

async function publishSay(
  api: SlackAgentApi,
  book: ThreadBook,
  target: SlackAgentRunTarget,
  executionId: string,
  args: z.infer<typeof SayArgsSchema>,
): Promise<void> {
  const stream = executionStream(executionId, target);
  await deliver(api, book, target, stream, [{ type: "markdown_text", text: args.text }]);
}

/**
 * Draws a timeline row the agent already emitted onto the Slack card.
 *
 * A step that opted into `slack_agent` gets this without the model calling
 * `slack.agent.stage`. An explicit stage call keeps the same task id.
 */
export async function projectSlackAgentTimeline(input: {
  executionId: string;
  outputContext: unknown;
  triggerContext: unknown;
  item: unknown;
}): Promise<void> {
  if (boundClient === undefined) return;
  const target = targetFromRun(input.outputContext, input.triggerContext);
  if (target === undefined) return;
  const book = threads.get(threadKey(target));
  if (book?.fallback === true) return;
  const api = agentApi(boundClient);
  if (api === undefined) return;
  if (!isRecord(input.item) || typeof input.item["type"] !== "string") return;
  try {
    if (input.item["type"] === "todo") {
      await projectTodo(api, bookFor(target), target, input.executionId, input.item);
      return;
    }
    if (input.item["type"] === "assistant_message") {
      await projectAssistantText(api, bookFor(target), target, input.executionId, input.item);
      return;
    }
    if (input.item["type"] === "tool_call") {
      await projectToolCall(api, bookFor(target), target, input.executionId, input.item);
      return;
    }
    if (input.item["type"] === "diff") {
      await projectDiff(boundClient, bookFor(target), target, input.executionId, input.item);
    }
  } catch (error) {
    if (error instanceof SlackAgentSurfaceError) return;
    reportSlackFailure(error, "slack.agent.mirror", target);
  }
}

/**
 * Counts one tool call on the automatic row, so the thread moves while the model works.
 *
 * The row is a readable sentence for the kind of action, never a tool name or an argument.
 * A tool of the Hub's own surface is skipped, and so is every call once the model published
 * a stage, because the model's stages are the card then. Only a call that reports a failure
 * turns the row into a warning.
 *
 * @param api - Agent surface calls of the workspace bot
 * @param book - The thread book
 * @param target - Channel and thread of the run
 * @param executionId - Run that emitted the call
 * @param item - Timeline item the daemon emitted
 * @returns Nothing
 */
async function projectToolCall(
  api: SlackAgentApi,
  book: ThreadBook,
  target: SlackAgentRunTarget,
  executionId: string,
  item: Record<string, unknown>,
): Promise<void> {
  const callId = typeof item["callId"] === "string" ? item["callId"] : undefined;
  const name = typeof item["name"] === "string" ? item["name"].trim() : "";
  if (callId === undefined || name.length === 0) return;
  if (isHubSurfaceTool(name)) return;
  const stream = executionStream(executionId, target);
  if (stream.modelStaged || stream.progress.closed) return;
  const progress = stream.progress;
  const status = slackToolStatus(item["status"]);
  if (status === "error") progress.failed = true;
  if (progress.seen.has(callId)) {
    // A failure that arrives after the call started still has to reach the row.
    if (status === "error" && progress.open)
      enqueueAutoRow(api, book, target, stream, "in_progress");
    return;
  }
  progress.seen.add(callId);
  progress.actions += 1;
  progress.since ??= clock();
  progress.locale = target.locale;
  const action = classifyAction(name);
  const run =
    progress.latest !== undefined && sameAction(progress.latest.action, action)
      ? progress.latest.run + 1
      : 1;
  progress.latest = { action, run };
  progress.open = true;
  enqueueAutoRow(api, book, target, stream, "in_progress");
}

/**
 * Closes the automatic row, when the card ends or the model takes over with its own stage.
 *
 * The row ends as done even when the Hub is the one closing it, because only a tool that
 * reported a failure is a failure. A rotation keeps it open, since the run goes on.
 *
 * @param api - Agent surface calls of the workspace bot
 * @param book - The thread book
 * @param target - Channel and thread of the run
 * @param stream - The execution's stream
 * @returns Nothing
 */
function closeAutoRow(
  api: SlackAgentApi,
  book: ThreadBook,
  target: SlackAgentRunTarget,
  stream: ExecutionStream,
): void {
  const progress = stream.progress;
  if (!progress.open) return;
  progress.open = false;
  progress.closed = true;
  enqueueAutoRow(api, book, target, stream, progress.failed ? "error" : "complete");
}

/**
 * Marks the open row done and sends whatever the rate limit was holding.
 *
 * @param api - Agent surface calls of the workspace bot
 * @param book - The thread book
 * @param target - Channel and thread of the run
 * @param stream - The execution's stream, when it has one
 * @param session - Session the card closes with
 * @returns Nothing
 */
async function settleOpenStep(
  api: SlackAgentApi,
  book: ThreadBook,
  target: SlackAgentRunTarget,
  stream: ExecutionStream | undefined,
  session: SlackAgentSessionStatus,
): Promise<void> {
  if (stream === undefined) return;
  // A rotation keeps the row open because the run continues on the next card.
  if (session !== "processing") closeAutoRow(api, book, target, stream);
  // The rows the rate limit was holding belong on the card this call is about to close.
  await flushProgress(api, book, target, stream);
}

/**
 * Builds the automatic row and queues it behind the rate limit.
 *
 * Everything is derived again from the totals, never appended to what an earlier update said.
 * The detail is only set when the row is no longer in progress, so one row never sends two
 * details that a client could join together.
 *
 * @param api - Agent surface calls of the workspace bot
 * @param book - The thread book
 * @param target - Channel and thread of the run
 * @param stream - The execution's stream
 * @param status - Whether the row is running, done, or failed
 * @returns Nothing
 */
function enqueueAutoRow(
  api: SlackAgentApi,
  book: ThreadBook,
  target: SlackAgentRunTarget,
  stream: ExecutionStream,
  status: SlackStreamTaskStatus,
): void {
  const progress = stream.progress;
  const latest = progress.latest;
  if (latest === undefined) return;
  const details =
    status === "in_progress"
      ? undefined
      : actionSummary(progress.locale, progress.actions, clock() - (progress.since ?? clock()));
  // Built whole and stored over the old row, so nothing of an earlier update survives in it.
  const task: TaskState = {
    id: AUTO_PROGRESS_ROW_ID,
    title: actionTitle(progress.locale, latest.action, latest.run),
    status,
    details,
  };
  stream.tasks.set(task.id, task);
  enqueueProgress(api, book, target, stream, taskChunk(task));
}

/**
 * Holds a progress chunk until the rate limit opens, then sends what is waiting.
 *
 * @param api - Agent surface calls of the workspace bot
 * @param book - The thread book
 * @param target - Channel and thread of the run
 * @param stream - The execution's stream
 * @param chunk - Row to draw
 * @returns Nothing
 */
function enqueueProgress(
  api: SlackAgentApi,
  book: ThreadBook,
  target: SlackAgentRunTarget,
  stream: ExecutionStream,
  chunk: SlackStreamChunk,
): void {
  const progress = stream.progress;
  progress.pending.push(chunk);
  if (progress.timer !== undefined) return;
  const wait = Math.max(0, AUTO_PROGRESS_MIN_INTERVAL_MS - (clock() - progress.lastSentAt));
  const timer = setTimeout(() => {
    progress.timer = undefined;
    flushProgress(api, book, target, stream).catch((error: unknown) => {
      reportSlackFailure(error, "slack.agent.progress", target);
    });
  }, wait);
  // A pending beat must not keep the process alive on its own.
  timer.unref();
  progress.timer = timer;
}

/**
 * Sends every progress chunk the rate limit held, if any.
 *
 * @param api - Agent surface calls of the workspace bot
 * @param book - The thread book
 * @param target - Channel and thread of the run
 * @param stream - The execution's stream
 * @returns Nothing
 */
async function flushProgress(
  api: SlackAgentApi,
  book: ThreadBook,
  target: SlackAgentRunTarget,
  stream: ExecutionStream,
): Promise<void> {
  const progress = stream.progress;
  if (progress.timer !== undefined) {
    clearTimeout(progress.timer);
    progress.timer = undefined;
  }
  if (progress.pending.length === 0) return;
  const chunks = progress.pending;
  progress.pending = [];
  progress.lastSentAt = clock();
  await deliver(api, book, target, stream, chunks);
}

/**
 * Closes a card that has been open long enough, before Slack's own limit closes it.
 *
 * Slack ends a stream ten minutes after it starts and marks every row that is still
 * `pending` or `in_progress` as `error`, so a silent run would show a warning on a step that
 * never failed. The beat closes the card with the session still `processing`, and the next
 * output opens the following one from the same tasks.
 *
 * @param api - Agent surface calls of the workspace bot
 * @param book - The thread book
 * @param target - Channel and thread of the run
 * @returns Nothing
 */
async function rotateExpiredStreams(
  api: SlackAgentApi,
  book: ThreadBook,
  target: SlackAgentRunTarget,
): Promise<void> {
  for (const stream of streamsFor(target)) {
    if (stream.ts === undefined || stream.openedAt === undefined) continue;
    if (clock() - stream.openedAt < STREAM_ROTATE_AFTER_MS) continue;
    // A card with no open step has nothing to lose to Slack's limit and nothing to move.
    const moving = stepsToMove(stream).length > 0;
    if (!moving && !autoRowOpen(stream)) continue;
    await closeStream(api, target, stream, "processing");
    // Only the Hub's own counter row would repeat on the new card, so the next action opens it.
    if (moving) await deliver(api, book, target, stream, []);
  }
}

/**
 * Maps a timeline tool status onto the card.
 *
 * @param value - Status the daemon reported
 * @returns Running unless the call clearly finished
 */
function slackToolStatus(value: unknown): SlackStreamTaskStatus {
  if (value === "completed" || value === "complete") return "complete";
  if (value === "failed" || value === "error") return "error";
  return "in_progress";
}

async function projectTodo(
  api: SlackAgentApi,
  book: ThreadBook,
  target: SlackAgentRunTarget,
  executionId: string,
  item: Record<string, unknown>,
): Promise<void> {
  const stream = executionStream(executionId, target);
  const tasks = Array.isArray(item["items"]) ? item["items"] : [];
  const chunks: SlackStreamChunk[] = [];
  if (stream.display === "plan" && stream.planTitle !== undefined && stream.tasks.size === 0) {
    chunks.push({ type: "plan_update", title: stream.planTitle });
  }
  for (const entry of tasks) {
    if (!isRecord(entry)) continue;
    const title = typeof entry["text"] === "string" ? entry["text"].trim() : "";
    if (title.length === 0) continue;
    const id = typeof entry["id"] === "string" && entry["id"].length > 0 ? entry["id"] : title;
    if (stream.explicitTaskIds.has(id)) continue;
    const task = rememberTask(stream, {
      id,
      title,
      status: slackTaskStatus(entry["status"], entry["completed"] === true),
    });
    chunks.push(taskChunk(task));
  }
  if (chunks.length === 0) return;
  await ensureCodeChannel(boundClient, book, target, executionId, chunks[0]);
  await deliver(api, book, target, stream, chunks);
}

async function projectAssistantText(
  api: SlackAgentApi,
  book: ThreadBook,
  target: SlackAgentRunTarget,
  executionId: string,
  item: Record<string, unknown>,
): Promise<void> {
  const text = typeof item["text"] === "string" ? item["text"] : "";
  if (text.length === 0) return;
  const messageId = typeof item["messageId"] === "string" ? item["messageId"] : "assistant";
  const stream = executionStream(executionId, target);
  const mode = stream.assistantTextMode;
  if (mode === "none") return;
  const previous = stream.assistantText.get(messageId) ?? "";
  const next = text.startsWith(previous) ? text.slice(previous.length) : text;
  stream.assistantText.set(messageId, previous + next);
  if (next.length === 0) return;
  // `final` keeps the text in the buffer. The last message is sent when the stream closes.
  if (mode === "final") {
    stream.lastAssistantMessageId = messageId;
    return;
  }
  const separate =
    stream.lastAssistantMessageId !== undefined && stream.lastAssistantMessageId !== messageId;
  stream.lastAssistantMessageId = messageId;
  await deliver(api, book, target, stream, [
    { type: "markdown_text", text: separate ? `\n\n${next}` : next },
  ]);
}

/**
 * Takes the last assistant message when the mode is `final`.
 *
 * The flag makes sure the text is sent once, whichever finish closes the stream first.
 *
 * @param stream - The execution's stream, when one exists
 * @returns The text owed to the thread, or undefined when nothing is owed
 */
function takeFinalAssistantText(stream: ExecutionStream | undefined): string | undefined {
  if (stream === undefined || stream.assistantTextMode !== "final") return undefined;
  if (stream.finalAssistantSent) return undefined;
  stream.finalAssistantSent = true;
  const messageId = stream.lastAssistantMessageId;
  if (messageId === undefined) return undefined;
  const text = stream.assistantText.get(messageId) ?? "";
  return text.length === 0 ? undefined : text;
}

async function projectDiff(
  client: SlackBotClient | undefined,
  book: ThreadBook,
  target: SlackAgentRunTarget,
  executionId: string,
  item: Record<string, unknown>,
): Promise<void> {
  const patch = typeof item["patch"] === "string" ? item["patch"] : "";
  if (patch.trim().length === 0) return;
  const channelId = await ensureCodeChannel(client, book, target, executionId, undefined);
  if (channelId === undefined || client?.setCodeChannelView === undefined) return;
  const baseBranch = typeof item["baseBranch"] === "string" ? item["baseBranch"] : undefined;
  const headBranch = typeof item["headBranch"] === "string" ? item["headBranch"] : undefined;
  const viewed = await client.setCodeChannelView({
    organizationId: target.organizationId,
    teamId: target.teamId,
    channelId,
    patch,
    ...(baseBranch === undefined ? {} : { baseBranch }),
    ...(headBranch === undefined ? {} : { headBranch }),
  });
  if (!viewed.ok) {
    reportSlackFailure(
      new Error(`Slack API ${viewed.error ?? "unknown_error"}`),
      "slack.agent.code_channel.view",
      target,
    );
  }
}

async function ensureCodeChannel(
  client: SlackBotClient | undefined,
  book: ThreadBook,
  target: SlackAgentRunTarget,
  executionId: string,
  firstChunk: SlackStreamChunk | undefined,
): Promise<string | undefined> {
  if (book.codeChannelId !== undefined) return book.codeChannelId;
  if (book.codeChannelSkipped || client?.createCodeChannel === undefined) return undefined;
  const title =
    target.block.plan_title ??
    target.block.session_title ??
    (firstChunk !== undefined && "title" in firstChunk ? firstChunk.title : "Code");
  const created = await client.createCodeChannel({
    organizationId: target.organizationId,
    teamId: target.teamId,
    name: title.slice(0, 80),
    sessionId: executionId,
    originChannelId: target.channelId,
    originMessageTs: target.threadTs,
  });
  if (!created.ok || created.channel === undefined) {
    if (
      created.error === "missing_scope" ||
      created.error === "not_agent_channel" ||
      created.error === "feature_disabled"
    ) {
      book.codeChannelSkipped = true;
    }
    return undefined;
  }
  book.codeChannelId = created.channel;
  if (client.setAgentSessionStatus !== undefined) {
    await client.setAgentSessionStatus({
      organizationId: target.organizationId,
      teamId: target.teamId,
      channelId: created.channel,
      status: "processing",
    });
  }
  if (client.setCodeChannelProperties !== undefined) {
    await client.setCodeChannelProperties({
      organizationId: target.organizationId,
      teamId: target.teamId,
      channelId: created.channel,
      items: [{ key: "session", label: title.slice(0, 80) }],
    });
  }
  return created.channel;
}

async function archiveOpenedCodeChannel(
  client: SlackBotClient,
  target: SlackAgentRunTarget,
  book: ThreadBook | undefined,
  messageTs: string | undefined,
): Promise<void> {
  if (book?.codeChannelId === undefined || client.archiveCodeChannel === undefined) return;
  try {
    await client.archiveCodeChannel({
      organizationId: target.organizationId,
      teamId: target.teamId,
      channelId: book.codeChannelId,
      ...(messageTs === undefined ? {} : { summaryMessageTs: messageTs }),
    });
  } catch (error) {
    reportSlackFailure(error, "slack.agent.code_channel.archive", target);
  }
}

function slackTaskStatus(status: unknown, completed: boolean): SlackStreamTaskStatus {
  if (status === "in_progress") return "in_progress";
  if (status === "completed" || status === "complete" || completed) return "complete";
  if (status === "error") return "error";
  return "pending";
}

function targetFromRun(
  outputContext: unknown,
  triggerContext: unknown,
): SlackAgentRunTarget | undefined {
  if (!isRecord(outputContext)) return undefined;
  const block = outputContext["slackAgent"];
  if (!isRecord(block)) return undefined;
  const organizationId = outputContext["organizationId"];
  const teamId = outputContext["teamId"];
  const channelId = outputContext["channelId"];
  const threadTs = outputContext["threadTs"];
  if (
    typeof organizationId !== "string" ||
    typeof teamId !== "string" ||
    typeof channelId !== "string" ||
    typeof threadTs !== "string"
  ) {
    return undefined;
  }
  const parsed = SlackAgentBlockSchema.safeParse(block);
  if (!parsed.success) return undefined;
  const locale = outputContext["locale"];
  return {
    organizationId,
    teamId,
    channelId,
    threadTs,
    authorId: readAuthorId(triggerContext),
    block: parsed.data,
    ...(typeof locale === "string" ? { locale } : {}),
  };
}

async function publishFinish(
  api: SlackAgentApi,
  book: ThreadBook,
  target: SlackAgentRunTarget,
  executionId: string,
  args: z.infer<typeof FinishArgsSchema>,
): Promise<void> {
  const stream = streams.get(executionId);
  await closeModelStream(
    api,
    book,
    target,
    executionId,
    stream,
    args.session,
    args.text,
    choicesForFinish(target, args.session, args.choices),
  );
}

async function publishFail(
  api: SlackAgentApi,
  book: ThreadBook,
  target: SlackAgentRunTarget,
  executionId: string,
  args: z.infer<typeof FailArgsSchema>,
): Promise<void> {
  const stream = executionStream(executionId, target);
  const session = args.session ?? "active";
  const failing = tasksToFail(stream, args.id);
  if (failing.length > 0 || args.id !== undefined) {
    const subjects = failing.length > 0 ? failing : [fallbackFailure(stream, args)];
    const chunks = subjects.map((task) => {
      task.status = "error";
      if (args.output !== undefined) task.output = args.output;
      if (args.title !== undefined) task.title = args.title;
      return taskChunk(task);
    });
    await deliver(api, book, target, stream, chunks);
  }
  await closeModelStream(api, book, target, executionId, stream, session, undefined, undefined);
}

async function publishTitle(
  api: SlackAgentApi,
  target: SlackAgentRunTarget,
  args: z.infer<typeof TitleArgsSchema>,
): Promise<void> {
  const renamed = await api.renameAgentSession({
    organizationId: target.organizationId,
    teamId: target.teamId,
    channelId: target.channelId,
    threadTs: target.threadTs,
    title: args.title,
  });
  if (renamed.ok) return;
  if (renamed.error !== "session_not_found") refuseOrThrow(renamed);
  const created = await api.setAgentSessionStatus({
    organizationId: target.organizationId,
    teamId: target.teamId,
    channelId: target.channelId,
    threadTs: target.threadTs,
    status: "processing",
  });
  refuseOrThrow(created);
  const book = threads.get(threadKey(target));
  if (book !== undefined) book.processingAt = clock();
  refuseOrThrow(
    await api.renameAgentSession({
      organizationId: target.organizationId,
      teamId: target.teamId,
      channelId: target.channelId,
      threadTs: target.threadTs,
      title: args.title,
    }),
  );
}

async function publishPrompts(
  api: SlackAgentApi,
  target: SlackAgentRunTarget,
  args: z.infer<typeof PromptsArgsSchema>,
): Promise<void> {
  refuseOrThrow(
    await api.setSuggestedPrompts({
      organizationId: target.organizationId,
      teamId: target.teamId,
      channelId: target.channelId,
      prompts: args.items,
      ...(args.title === undefined ? {} : { title: args.title }),
    }),
  );
}

/**
 * Closes the run's Slack message and puts the choice buttons on it.
 *
 * A run that streamed work has a card to close. A run that only replied has a plain message,
 * and the buttons go on that message instead of a second one: one answer, one message.
 *
 * @returns Nothing
 */
async function closeModelStream(
  api: SlackAgentApi,
  book: ThreadBook,
  target: SlackAgentRunTarget,
  executionId: string,
  stream: ExecutionStream | undefined,
  session: SlackAgentSessionStatus,
  text: string | undefined,
  choices: readonly SlackChoice[] | undefined,
): Promise<void> {
  await settleOpenStep(api, book, target, stream, session);
  const choiceBlocks = choices === undefined ? [] : slackChoiceBlocks(choices);
  const feedback = session === "processing" ? [] : slackFeedbackBlocks();
  const blocks =
    (stream?.ts !== undefined && feedback.length > 0) || choiceBlocks.length > 0
      ? [...choiceBlocks, ...feedback]
      : undefined;
  const owed = takeFinalAssistantText(stream);
  noteFinishReplied(executionId, owed, text, choices);
  if (stream?.ts !== undefined) {
    await stopWithAssistantText(api, book, target, stream, session, blocks, owed, text);
  } else if (blocks !== undefined || owed !== undefined) {
    const fallback = text ?? choices?.map((choice) => choice.label).join(" · ") ?? "";
    const attached =
      blocks === undefined || choiceBlocks.length === 0
        ? false
        : await attachChoicesToReply(api, target, executionId, blocks, owed, text);
    if (!attached) {
      // The labels alone are only a notification fallback; the text the run wrote is a section,
      // so a message with blocks still shows it above the buttons.
      await postFinishMessage(
        api,
        target,
        joinAssistantText(owed, fallback),
        joinAssistantText(owed, text ?? ""),
        blocks,
      );
    }
    await setSession(api, target, session);
  } else {
    await setSession(api, target, session);
  }
  book.heldSession = session;
  book.agentClosed = true;
}

/** Records that a finish wrote something the person reads: text, owed assistant text or buttons. */
function noteFinishReplied(
  executionId: string,
  owed: string | undefined,
  text: string | undefined,
  choices: readonly SlackChoice[] | undefined,
): void {
  if (owed !== undefined || (text ?? "").trim().length > 0 || (choices?.length ?? 0) > 0) {
    noteSlackRunReplied(executionId);
  }
}

/**
 * Puts the choice buttons under the message this execution's reply already posted.
 *
 * Slack renders blocks instead of the message text once a message has any, so the reply goes
 * back as section blocks and the buttons follow it.
 *
 * @param api - Workspace bot
 * @param target - Channel and thread of the run
 * @param executionId - Execution whose reply may carry the buttons
 * @param blocks - Choice buttons, and the feedback line when the session allows it
 * @param owed - Assistant text this close still owes the thread, when the model streamed some
 * @param text - Text the finish carries, when the agent sent any
 * @returns Whether the reply message now carries the buttons
 */
async function attachChoicesToReply(
  api: SlackAgentApi,
  target: SlackAgentRunTarget,
  executionId: string,
  blocks: readonly Record<string, unknown>[],
  owed: string | undefined,
  text: string | undefined,
): Promise<boolean> {
  const reply = takeSlackReply(executionId);
  if (reply === undefined || api.updateMessage === undefined) return false;
  const content = joinAssistantText(owed, text ?? "");
  const body = content.length === 0 ? reply.text : `${reply.text}\n\n${content}`;
  const sections = slackContentBlocks(body);
  const update = (bodyBlocks: readonly Record<string, unknown>[]) =>
    api.updateMessage?.({
      organizationId: target.organizationId,
      teamId: target.teamId,
      channelId: target.channelId,
      messageTs: reply.messageTs,
      text: body,
      blocks: [...bodyBlocks, ...blocks],
    }) ?? Promise.resolve<SlackApiResult>({ ok: false });
  let updated = await update(sections.blocks);
  if (sections.textOnlyBlocks !== undefined && refusedBlocks(updated)) {
    warnTablesRefused(target, updated.error);
    updated = await update(sections.textOnlyBlocks);
  }
  if (updated.ok) return true;
  reportSlackFailure(
    new Error(`Slack API ${updated.error ?? "unknown_error"}`),
    "slack.agent.finish.choices",
    target,
  );
  return false;
}

/**
 * Posts the finish's own message: the run's text and, when there are any, the buttons.
 *
 * Without buttons the client turns tables into table blocks itself. With buttons, the body goes
 * first as section and table blocks; when Slack refuses those, the same message posts once more
 * with the tables drawn as code blocks.
 *
 * @param notification - Message text Slack shows in notifications
 * @param body - Text the run wrote, shown above the buttons
 * @param blocks - Choice buttons and the feedback line, if any
 */
async function postFinishMessage(
  api: SlackAgentApi,
  target: SlackAgentRunTarget,
  notification: string,
  body: string,
  blocks: readonly Record<string, unknown>[] | undefined,
): Promise<void> {
  const message = {
    organizationId: target.organizationId,
    teamId: target.teamId,
    channelId: target.channelId,
    threadTs: target.threadTs,
    content: notification,
  };
  if (blocks === undefined) {
    await api.sendMessage(message);
    return;
  }
  if (body.length === 0) {
    await api.sendMessage({ ...message, blocks });
    return;
  }
  const sections = slackContentBlocks(body);
  const sent = await api.sendMessage({ ...message, blocks: [...sections.blocks, ...blocks] });
  if (sections.textOnlyBlocks === undefined || !refusedBlocks(sent)) return;
  warnTablesRefused(target, sent?.error);
  await api.sendMessage({ ...message, blocks: [...sections.textOnlyBlocks, ...blocks] });
}

function refusedBlocks(result: SlackApiResult | void): result is SlackApiResult {
  return result !== undefined && !result.ok && isSlackBlocksError(result.error);
}

function warnTablesRefused(target: SlackAgentRunTarget, error: string | undefined): void {
  logger.warn(
    {
      provider: "slack",
      operation: "slack.agent.finish.tables",
      teamId: target.teamId,
      channelId: target.channelId,
      error,
    },
    "Slack refused the table blocks; posting the message as text",
  );
}

/**
 * Puts the last answer, and any text the finish carries, on the closing stream.
 *
 * @returns Nothing
 */
async function stopWithAssistantText(
  api: SlackAgentApi,
  book: ThreadBook,
  target: SlackAgentRunTarget,
  stream: ExecutionStream,
  session: SlackAgentSessionStatus,
  blocks: readonly Record<string, unknown>[] | undefined,
  owed: string | undefined,
  text: string | undefined,
): Promise<void> {
  const chunks: SlackStreamChunk[] = [
    ...handedOverRows(stream, target.locale),
    ...(owed === undefined ? [] : [{ type: "markdown_text" as const, text: owed }]),
    ...(text === undefined ? [] : [{ type: "markdown_text" as const, text }]),
  ];
  if (stream.ts === undefined) return;
  const stopped = await api.stopAgentStream({
    organizationId: target.organizationId,
    teamId: target.teamId,
    channelId: target.channelId,
    streamTs: stream.ts,
    ...(chunks.length === 0 ? {} : { chunks }),
    sessionStatus: session,
    ...(blocks === undefined ? {} : { blocks }),
  });
  stream.ts = undefined;
  if (!stopped.ok && stopped.error === "stopped_by_user") {
    stoppedThreads.add(book.key);
    throw new SlackAgentSurfaceError("The person stopped this Slack session.");
  }
  if (!stopped.ok && stopped.error !== "message_not_in_streaming_state") refuseOrThrow(stopped);
}

function joinAssistantText(owed: string | undefined, fallback: string): string {
  if (owed === undefined) return fallback;
  return fallback.length === 0 ? owed : `${owed}\n\n${fallback}`;
}

async function deliver(
  api: SlackAgentApi,
  book: ThreadBook,
  target: SlackAgentRunTarget,
  stream: ExecutionStream,
  chunks: SlackStreamChunk[],
): Promise<void> {
  await renewProcessing(api, book, target);
  // A blank text chunk draws nothing, so it never counts as something to show.
  let outgoing = chunks.filter(
    (chunk) => chunk.type !== "markdown_text" || chunk.text.trim() !== "",
  );
  // A real row takes over from the placeholder, which closes as done.
  const retired = retireWorkingRow(stream, outgoing);
  if (retired !== undefined) outgoing = [retired, ...outgoing];
  // A finished row that is already on a card, unchanged, is not news. Dropping it here, before
  // the card is judged expired, is what keeps a repeated "complete" from rotating the card.
  const received = outgoing.length;
  outgoing = outgoing.filter((chunk) => !alreadyDrawnAsClosed(stream, chunk));
  if (received > 0 && outgoing.length === 0) {
    await closeIfIdle(api, book, target, stream);
    return;
  }
  const expired =
    stream.ts !== undefined &&
    stream.openedAt !== undefined &&
    clock() - stream.openedAt >= STREAM_ROTATE_AFTER_MS;
  if (expired) await closeStream(api, target, stream, "processing");
  if (stream.ts !== undefined) {
    const appended = await api.appendAgentStream({
      organizationId: target.organizationId,
      teamId: target.teamId,
      channelId: target.channelId,
      streamTs: stream.ts,
      chunks: outgoing,
    });
    if (appended.ok || appended.error !== "message_not_in_streaming_state") {
      refuseOrThrow(appended);
      rememberDrawn(stream, outgoing);
      await closeIfIdle(api, book, target, stream);
      return;
    }
    // Slack already ended this card (its own ten-minute limit), so the rows open on it move
    // to a new one instead of being lost on a card nobody can append to.
    stream.ts = undefined;
  }
  // A card opened for the first time carries the plan the thread already had, closed steps
  // included. A rotation is the same card, so it only resends what is still running.
  const firstOpen = stream.openedAt === undefined;
  stream.tasks.delete(WORKING_ROW_ID);
  let opening = openingChunks(stream, outgoing, firstOpen);
  if (!firstOpen && !opening.some((chunk) => chunk.type === "task_update")) {
    // Nothing is running and nothing new arrived: the execution is only waiting, and a new
    // card would be empty. The next real output opens it.
    if (outgoing.length === 0) return;
    opening = [...opening, workingRow(stream, target.locale)];
  }
  const started = await api.startAgentStream({
    organizationId: target.organizationId,
    teamId: target.teamId,
    channelId: target.channelId,
    threadTs: target.threadTs,
    taskDisplayMode: stream.display,
    chunks: opening,
    ...recipients(target, book),
  });
  refuseOrThrow(started);
  if (started.ts === undefined) throw new Error("Slack API stream timestamp missing");
  stream.ts = started.ts;
  rememberDrawn(stream, opening);
  stream.openedAt = clock();
  stream.firstOpenedAt ??= stream.openedAt;
  armRotation(api, book, target, stream);
  await settleIdleSession(api, book, target);
  await closeIfIdle(api, book, target, stream);
}

/** The text that tells whether a row looks the same as it did the last time it was drawn. */
function rowSignature(chunk: Extract<SlackStreamChunk, { type: "task_update" }>): string {
  return JSON.stringify([chunk.status, chunk.title, chunk.details ?? null]);
}

/**
 * Whether this chunk is a finished row that a card of this execution already shows.
 *
 * @param stream - The execution's stream
 * @param chunk - Chunk about to be drawn
 * @returns True for a complete or failed row identical to the one last drawn
 */
function alreadyDrawnAsClosed(stream: ExecutionStream, chunk: SlackStreamChunk): boolean {
  if (chunk.type !== "task_update") return false;
  if (chunk.status !== "complete" && chunk.status !== "error") return false;
  return stream.drawn.get(chunk.id) === rowSignature(chunk);
}

/** Records the rows a card was just sent, so a later identical send can be recognised. */
function rememberDrawn(stream: ExecutionStream, chunks: readonly SlackStreamChunk[]): void {
  for (const chunk of chunks) {
    if (chunk.type === "task_update") stream.drawn.set(chunk.id, rowSignature(chunk));
  }
}

/** Steps a rotation has to draw again: open rows of the agent, not the Hub's own counters. */
function stepsToMove(stream: ExecutionStream): TaskState[] {
  return [...stream.tasks.values()].filter(
    (task) =>
      task.id !== WORKING_ROW_ID &&
      task.id !== AUTO_PROGRESS_ROW_ID &&
      (task.status === "pending" || task.status === "in_progress"),
  );
}

/** Whether the Hub's own "doing something" row is still running on the card. */
function autoRowOpen(stream: ExecutionStream): boolean {
  return stream.tasks.get(AUTO_PROGRESS_ROW_ID)?.status === "in_progress";
}

/**
 * Closes a card at once when no turn is working and no step is left open on it.
 *
 * That is the end of what the deploy follow writes after the agent finished: every row is
 * done, so nothing on the card moves any more and its status must not keep spinning.
 *
 * @param api - Agent surface calls of the workspace bot
 * @param book - The thread book
 * @param target - Channel and thread of the run
 * @param stream - The card that was just written
 * @returns Nothing
 */
async function closeIfIdle(
  api: SlackAgentApi,
  book: ThreadBook,
  target: SlackAgentRunTarget,
  stream: ExecutionStream,
): Promise<void> {
  if (book.turnActive !== false || stream.ts === undefined) return;
  const open = [...stream.tasks.values()].some(
    (task) => task.status === "pending" || task.status === "in_progress",
  );
  if (open) return;
  await closeStream(api, target, stream, "active");
}

/** Id of the placeholder row a card carries when it has no other row to show. */
const WORKING_ROW_ID = "hub-working";

/**
 * The row a rotated card shows when no step is running, so it is never empty.
 *
 * @param stream - The execution's stream
 * @param locale - Locale of the run
 * @returns The spinner row, also remembered so a close or a real row can end it
 */
function workingRow(stream: ExecutionStream, locale: string | undefined): SlackStreamChunk {
  const minutes = Math.max(1, Math.floor((clock() - (stream.firstOpenedAt ?? clock())) / 60_000));
  const english = locale?.toLowerCase().startsWith("en") === true;
  const task: TaskState = {
    id: WORKING_ROW_ID,
    title: english ? `Working… · ${minutes} min` : `Trabalhando… · ${minutes} min`,
    status: "in_progress",
    details: undefined,
  };
  stream.tasks.set(task.id, task);
  return taskChunk(task);
}

/**
 * Closes the placeholder row as done once a real row is on its way to the card.
 *
 * @param stream - The execution's stream
 * @param outgoing - Chunks about to be sent
 * @returns The chunk that ends the placeholder, when there was one to end
 */
function retireWorkingRow(
  stream: ExecutionStream,
  outgoing: readonly SlackStreamChunk[],
): SlackStreamChunk | undefined {
  const working = stream.tasks.get(WORKING_ROW_ID);
  if (working === undefined) return undefined;
  if (!outgoing.some((chunk) => chunk.type === "task_update" && chunk.id !== WORKING_ROW_ID)) {
    return undefined;
  }
  stream.tasks.delete(WORKING_ROW_ID);
  return stream.ts === undefined ? undefined : taskChunk({ ...working, status: "complete" });
}

/**
 * Schedules the close of a card a little before Slack ends it.
 *
 * With a run in flight the card closes as `processing` and the next output opens the
 * following one. With no run (the follow script writing after the Kevin turn ended) the card
 * closes as `active`, so the session is not left showing a working indicator nobody renews.
 *
 * @param api - Agent surface calls of the workspace bot
 * @param book - The thread book
 * @param target - Channel and thread of the run
 * @param stream - The card that just opened
 * @returns Nothing
 */
function armRotation(
  api: SlackAgentApi,
  book: ThreadBook,
  target: SlackAgentRunTarget,
  stream: ExecutionStream,
): void {
  if (stream.rotateTimer !== undefined) clearTimeout(stream.rotateTimer);
  const openedTs = stream.ts;
  const timer = setTimeout(() => {
    stream.rotateTimer = undefined;
    if (stream.ts === undefined || stream.ts !== openedTs) return;
    // With no step open there is nothing a Slack timeout could turn into a warning, and a
    // new card would have nothing to show. The card stays, and the next output replaces it
    // if Slack ended it meanwhile.
    const moving = stepsToMove(stream).length > 0;
    const session = book.turnActive !== false ? "processing" : "active";
    if (!moving) {
      // The Hub's own counter row would be turned into a warning by Slack's limit, and a card
      // that nobody works on would keep the working status. Both close the card, and nothing
      // is redrawn: the next action opens a fresh card, so the thread does not fill with
      // copies of the same line.
      if (autoRowOpen(stream) || book.turnActive === false) {
        closeStream(api, target, stream, session).catch((error: unknown) => {
          reportSlackFailure(error, "slack.agent.stream.rotate", target);
        });
      }
      return;
    }
    // The rows that go on are drawn again on the new card right away, with their real status,
    // so the thread never shows a finished-looking card for work that is still running.
    closeStream(api, target, stream, session)
      .then(() => deliver(api, book, target, stream, []))
      .catch((error: unknown) => {
        reportSlackFailure(error, "slack.agent.stream.rotate", target);
      });
  }, STREAM_ROTATE_AFTER_MS);
  // The timer must never be the only reason the process stays alive.
  timer.unref();
  stream.rotateTimer = timer;
}

/**
 * A new stream does not keep the tasks from the message Slack just closed.
 * Resend the plan, then the chunks for this call.
 *
 * @param stream - The execution's stream
 * @param delta - Chunks this call is publishing
 * @param includeClosedTasks - True for a card opened for the first time, so a reopened plan
 * keeps its closed steps; false for a rotation, which only resends what is still running
 * @returns Chunks that open the stream
 */
function openingChunks(
  stream: ExecutionStream,
  delta: readonly SlackStreamChunk[],
  includeClosedTasks: boolean,
): SlackStreamChunk[] {
  const chunks: SlackStreamChunk[] = [];
  if (stream.display === "plan" && stream.planTitle !== undefined) {
    chunks.push({ type: "plan_update", title: stream.planTitle });
  }
  const replaced = new Set(
    delta.flatMap((chunk) => (chunk.type === "task_update" ? [chunk.id] : [])),
  );
  for (const task of stream.tasks.values()) {
    if (!includeClosedTasks && (task.status === "complete" || task.status === "error")) continue;
    if (replaced.has(task.id)) continue;
    chunks.push(taskChunk(task));
  }
  chunks.push(...delta);
  return chunks;
}

/**
 * Sets the native "working" indicator again and records when it happened.
 *
 * @param api - Agent surface calls of the workspace bot
 * @param book - The thread whose run is in flight
 * @param target - Channel and thread of the run
 * @returns Nothing
 */
async function refreshProcessing(
  api: SlackAgentApi,
  book: ThreadBook,
  target: SlackAgentRunTarget,
): Promise<void> {
  if (book.turnActive === false) return;
  const renewed = await api.setAgentSessionStatus({
    organizationId: target.organizationId,
    teamId: target.teamId,
    channelId: target.channelId,
    threadTs: target.threadTs,
    status: "processing",
  });
  refuseOrThrow(renewed);
  book.processingAt = clock();
}

/**
 * Renews the indicator on a delivery, when enough time has passed since the last renewal.
 *
 * @param api - Agent surface calls of the workspace bot
 * @param book - The thread whose run is in flight
 * @param target - Channel and thread of the run
 * @returns Nothing
 */
async function renewProcessing(
  api: SlackAgentApi,
  book: ThreadBook,
  target: SlackAgentRunTarget,
): Promise<void> {
  // A row written after the turn ended (the deploy follow) is not work of the agent, so it
  // must not bring the status and its stop button back.
  if (book.turnActive === false) return;
  if (book.processingAt !== undefined && clock() - book.processingAt <= PROCESSING_RENEW_AFTER_MS) {
    return;
  }
  await refreshProcessing(api, book, target);
}

/**
 * Puts the session back to idle after a card was written while no turn is working.
 *
 * Opening a stream can show the working status by itself, and that status carries the stop
 * button. With nobody working, the button would spin until Slack gave up, so the session is
 * set to `active` again. A failure here only costs the cosmetic reset, so it is reported and
 * not thrown.
 *
 * @param api - Agent surface calls of the workspace bot
 * @param book - The thread book
 * @param target - Channel and thread of the run
 * @returns Nothing
 */
async function settleIdleSession(
  api: SlackAgentApi,
  book: ThreadBook,
  target: SlackAgentRunTarget,
): Promise<void> {
  if (book.turnActive !== false) return;
  try {
    await setSession(api, target, book.heldSession === "suspended" ? "suspended" : "active");
  } catch (error) {
    reportSlackFailure(error, "slack.agent.session.idle", target);
  }
}

/**
 * Keeps the indicator alive while the run works, without waiting for a surface output.
 *
 * Slack drops the status on its own, and the model can spend minutes reading before it
 * publishes. A failing beat is reported and the next one still runs.
 *
 * @param api - Agent surface calls of the workspace bot
 * @param book - The thread whose run is in flight
 * @param target - Channel and thread of the run
 * @returns Nothing
 */
function startProcessingHeartbeat(
  api: SlackAgentApi,
  book: ThreadBook,
  target: SlackAgentRunTarget,
): void {
  stopProcessingHeartbeat(book);
  const beat = setInterval(() => {
    if (book.turnActive === false) return;
    rotateExpiredStreams(api, book, target).catch((error: unknown) => {
      reportSlackFailure(error, "slack.agent.stream.rotate", target);
    });
    refreshProcessing(api, book, target).catch((error: unknown) => {
      reportSlackFailure(error, "slack.agent.session.heartbeat", target);
    });
  }, PROCESSING_HEARTBEAT_MS);
  // The beat must never be the only reason the process stays alive.
  beat.unref();
  book.heartbeat = beat;
}

/**
 * Stops the indicator heartbeat.
 *
 * @param book - The thread whose run ended, when it has a book
 * @returns Nothing
 */
function stopProcessingHeartbeat(book: ThreadBook | undefined): void {
  if (book?.heartbeat === undefined) return;
  clearInterval(book.heartbeat);
  book.heartbeat = undefined;
}

async function closeStream(
  api: SlackAgentApi,
  target: SlackAgentRunTarget,
  stream: ExecutionStream,
  session: SlackAgentSessionStatus,
): Promise<void> {
  await settleOpenStep(api, bookFor(target), target, stream, session);
  // Whatever the rate limit was holding lands before the card closes.
  if (stream.ts === undefined) return;
  const streamTs = stream.ts;
  // Slack cannot append to a stream after its clock runs out, so the Hub opens the next
  // card on a new message. Deleting the superseded message keeps one card in the thread.
  const superseded = session === "processing" && api.deleteMessage !== undefined;
  const blocks = session === "processing" ? undefined : slackFeedbackBlocks();
  // A rotation keeps the buffered text for the next stream. Only the final close sends it.
  const owed = session === "processing" ? undefined : takeFinalAssistantText(stream);
  const handedOver = superseded ? [] : handedOverRows(stream, target.locale);
  const closing: SlackStreamChunk[] = [
    ...handedOver,
    ...(owed === undefined ? [] : [{ type: "markdown_text" as const, text: owed }]),
  ];
  const stopped = await api.stopAgentStream({
    organizationId: target.organizationId,
    teamId: target.teamId,
    channelId: target.channelId,
    streamTs,
    ...(closing.length === 0 ? {} : { chunks: closing }),
    sessionStatus: session,
    ...(blocks === undefined ? {} : { blocks }),
  });
  stream.ts = undefined;
  if (stopped.ok || stopped.error === "message_not_in_streaming_state") {
    if (superseded) await removeSupersededCard(api, target, streamTs);
    return;
  }
  if (stopped.error === "stopped_by_user") {
    stoppedThreads.add(threadKey(target));
    throw new SlackAgentSurfaceError("The person stopped this Slack session.");
  }
  refuseOrThrow(stopped);
}

/**
 * Drops a rotated agent card people should not read any more.
 *
 * @param api - Workspace bot
 * @param target - Channel and thread of the run
 * @param streamTs - Timestamp of the message to remove
 */
async function removeSupersededCard(
  api: SlackAgentApi,
  target: SlackAgentRunTarget,
  streamTs: string,
): Promise<void> {
  if (api.deleteMessage === undefined) return;
  try {
    const removed = await api.deleteMessage({
      organizationId: target.organizationId,
      teamId: target.teamId,
      channelId: target.channelId,
      messageTs: streamTs,
    });
    if (!removed.ok && removed.error !== "message_not_found") {
      logger.warn(
        {
          provider: "slack",
          operation: "slack.agent.stream.supersede",
          error: removed.error,
        },
        "Slack agent card was not deleted after rotation",
      );
    }
  } catch (error) {
    reportSlackFailure(error, "slack.agent.stream.supersede", target);
  }
}

/**
 * Rows a closing card hands over to the next one, drawn as done on the card that ends.
 *
 * Slack turns every row still `pending` or `in_progress` into `error` when a stream stops,
 * so a step that was only waiting or running would end as a warning. The row is closed on
 * this card with a note, and the stream state keeps its real status, so the next card opens
 * with the spinner or the queued row it should have. A row that already failed keeps its
 * error and is not touched.
 *
 * @param stream - The card that is closing
 * @param locale - Locale of the run, for the note
 * @returns Chunks that close the open rows of this card
 */
function handedOverRows(stream: ExecutionStream, locale: string | undefined): SlackStreamChunk[] {
  const note =
    locale?.toLowerCase().startsWith("en") === true
      ? "Continues on the next card"
      : "Continua no próximo card";
  return [...stream.tasks.values()]
    .filter((task) => task.status === "pending" || task.status === "in_progress")
    .map((task) => Object.assign(taskChunk(task), { status: "complete" as const, details: note }));
}

async function markInProgressFailed(
  api: SlackAgentApi,
  target: SlackAgentRunTarget,
  stream: ExecutionStream,
  failureReason: string | undefined,
): Promise<void> {
  // The Hub's own row ends as done: the run dying is not a failure of that step.
  const failing = [...stream.tasks.values()].filter(
    (task) => task.status === "in_progress" && task.id !== AUTO_PROGRESS_ROW_ID,
  );
  if (failing.length === 0) return;
  for (const task of failing) {
    task.status = "error";
    task.failedByHub = true;
    // A warning with no reason reads as a step that broke. Say the run ended instead.
    if (failureReason !== undefined && failureReason.length > 0) task.details = failureReason;
  }
  if (stream.ts === undefined) return;
  const marked = await api.appendAgentStream({
    organizationId: target.organizationId,
    teamId: target.teamId,
    channelId: target.channelId,
    streamTs: stream.ts,
    chunks: failing.map((task) => taskChunk(task)),
  });
  if (marked.ok || CLOSED_STREAM_ERRORS.has(marked.error ?? "")) return;
  refuseOrThrow(marked);
}

async function setSession(
  api: SlackAgentApi,
  target: SlackAgentRunTarget,
  status: SlackAgentSessionStatus,
): Promise<void> {
  refuseOrThrow(
    await api.setAgentSessionStatus({
      organizationId: target.organizationId,
      teamId: target.teamId,
      channelId: target.channelId,
      threadTs: target.threadTs,
      status,
    }),
  );
}

async function sendConfiguredPrompts(
  api: SlackAgentApi,
  target: SlackAgentRunTarget,
): Promise<void> {
  const prompts = target.block.prompts;
  if (prompts === undefined) return;
  try {
    const result = await api.setSuggestedPrompts({
      organizationId: target.organizationId,
      teamId: target.teamId,
      channelId: target.channelId,
      prompts: prompts.items,
      ...(prompts.title === undefined ? {} : { title: prompts.title }),
    });
    if (result.ok) return;
    logger.warn(
      {
        provider: "slack",
        operation: "slack.agent.prompts",
        teamId: target.teamId,
        channelId: target.channelId,
        error: result.error,
      },
      "Slack suggested prompts were not updated",
    );
  } catch (error) {
    reportSlackFailure(error, "slack.agent.prompts", target);
  }
}

function tasksToFail(stream: ExecutionStream, id: string | undefined): TaskState[] {
  if (id !== undefined) {
    const named = stream.tasks.get(id);
    return named === undefined ? [] : [named];
  }
  return [...stream.tasks.values()].filter((task) => task.status === "in_progress");
}

function fallbackFailure(stream: ExecutionStream, args: z.infer<typeof FailArgsSchema>): TaskState {
  const task: TaskState = {
    id: args.id ?? "failed",
    title: args.title ?? "Failed",
    status: "error",
    ...(args.output === undefined ? {} : { output: args.output }),
  };
  stream.tasks.set(task.id, task);
  return task;
}

function rememberTask(
  stream: ExecutionStream,
  next: {
    id: string;
    title: string;
    status: SlackStreamTaskStatus;
    details?: string | undefined;
    output?: string | undefined;
    sources?: SlackStreamSource[] | undefined;
  },
): TaskState {
  const current = stream.tasks.get(next.id);
  const task: TaskState = {
    id: next.id,
    title: next.title,
    status: next.status,
    details: next.details ?? current?.details,
    output: next.output ?? current?.output,
    sources: next.sources ?? current?.sources,
  };
  stream.tasks.set(task.id, task);
  return task;
}

function taskChunk(task: TaskState): SlackStreamChunk {
  return {
    type: "task_update",
    id: task.id,
    title: task.title,
    status: task.status,
    ...(task.details === undefined ? {} : { details: task.details }),
    ...(task.output === undefined ? {} : { output: task.output }),
    ...(task.sources === undefined ? {} : { sources: task.sources }),
  };
}

/**
 * The stream of one execution, created on first use.
 *
 * The card belongs to the execution, so a run that resumes the thread opens a new one. It
 * starts from the plan the thread's last card had, which is how the steps stay in one list.
 *
 * @param executionId - Run that owns the stream
 * @param target - Channel and thread of the run
 * @returns The execution's stream
 */
function executionStream(executionId: string, target: SlackAgentRunTarget): ExecutionStream {
  const existing = streams.get(executionId);
  if (existing !== undefined) return existing;
  const carried = threads.get(threadKey(target))?.lastStream;
  const created: ExecutionStream = {
    executionId,
    threadKey: threadKey(target),
    display: target.block.display,
    planTitle:
      target.block.display === "plan" ? (target.block.plan_title ?? carried?.planTitle) : undefined,
    ts: undefined,
    openedAt: undefined,
    rotateTimer: undefined,
    firstOpenedAt: undefined,
    drawn: new Map(),
    tasks: carriedTasks(carried),
    explicitTaskIds: new Set(carried?.explicitTaskIds),
    modelStaged: false,
    assistantTextMode: target.block.assistant_text ?? "all",
    progress: {
      seen: new Set(),
      actions: 0,
      latest: undefined,
      locale: undefined,
      since: undefined,
      failed: false,
      open: false,
      closed: false,
      pending: [],
      timer: undefined,
      lastSentAt: 0,
    },
    assistantText: new Map(),
    lastAssistantMessageId: undefined,
    finalAssistantSent: false,
  };
  streams.set(executionId, created);
  return created;
}

/**
 * The steps a resumed run starts from.
 *
 * A row the Hub closed as failed belonged to the run that died, so it comes back as pending
 * instead of a warning this attempt did not earn. A step the model itself failed keeps its
 * error.
 *
 * @param carried - The card the thread's last run left, when it had one
 * @returns The task map of the new stream
 */
function carriedTasks(carried: ExecutionStream | undefined): Map<string, TaskState> {
  const tasks = new Map<string, TaskState>();
  for (const [id, task] of carried?.tasks ?? []) {
    tasks.set(
      id,
      task.failedByHub === true ? { ...task, status: "pending", failedByHub: false } : task,
    );
  }
  return tasks;
}

function streamsFor(target: SlackAgentRunTarget): ExecutionStream[] {
  const key = threadKey(target);
  return [...streams.values()].filter((stream) => stream.threadKey === key);
}

function forgetStreams(target: SlackAgentRunTarget): void {
  const key = threadKey(target);
  const book = threads.get(key);
  for (const [executionId, stream] of streams) {
    if (stream.threadKey !== key) continue;
    // A pending progress beat belongs to this run only.
    if (stream.progress.timer !== undefined) clearTimeout(stream.progress.timer);
    stream.progress.timer = undefined;
    // The next run of this thread reopens what this one left on screen.
    if (book !== undefined && stream.tasks.size > 0) book.lastStream = stream;
    streams.delete(executionId);
  }
}

function assertRunnable(target: SlackAgentRunTarget): ThreadBook {
  const key = threadKey(target);
  if (stoppedThreads.has(key)) {
    throw new SlackAgentSurfaceError("The person stopped this Slack session.");
  }
  const book = bookFor(target);
  if (book.fallback) {
    throw new SlackAgentSurfaceError("Slack agent surface is not available.");
  }
  return book;
}

function bookFor(target: SlackAgentRunTarget): ThreadBook {
  const key = threadKey(target);
  const existing = threads.get(key);
  if (existing !== undefined) {
    if (target.authorId !== undefined) existing.authorId = target.authorId;
    return existing;
  }
  const created: ThreadBook = {
    key,
    organizationId: target.organizationId,
    teamId: target.teamId,
    channelId: target.channelId,
    threadTs: target.threadTs,
    authorId: target.authorId,
    fallback: false,
    processingAt: undefined,
    heldSession: undefined,
    agentClosed: false,
    codeChannelId: undefined,
    codeChannelSkipped: false,
    heartbeat: undefined,
    turnActive: undefined,
    idlePaused: false,
    lastStream: undefined,
  };
  threads.set(key, created);
  return created;
}

function recipients(
  target: SlackAgentRunTarget,
  book: ThreadBook,
): { recipientUserId?: string; recipientTeamId?: string } {
  if (target.channelId.startsWith("D")) return {};
  const userId = target.authorId ?? book.authorId;
  if (userId === undefined) return {};
  return { recipientUserId: userId, recipientTeamId: target.teamId };
}

/**
 * The buttons for this finish, when the agent asked for them and the session can still answer.
 *
 * @param target - The run's Slack block
 * @param session - The session this finish leaves behind
 * @param choices - Options from `slack_finish`, when the agent sent any
 * @returns The choices to render, or undefined when this finish stays plain
 */
function choicesForFinish(
  target: SlackAgentRunTarget,
  session: SlackAgentSessionStatus,
  choices: ReadonlyArray<z.infer<typeof ChoiceArgsSchema>> | undefined,
): readonly SlackChoice[] | undefined {
  if (choices === undefined) return undefined;
  if (target.block.feedback !== true) {
    throw new SlackAgentSurfaceError(
      "This trigger has feedback turned off, so a click would not come back.",
    );
  }
  if (session !== "active" && session !== "suspended") {
    throw new SlackAgentSurfaceError("Choices need the session to stay active or suspended.");
  }
  return choices.map((choice) => {
    const label = choice.label.trim();
    const value = (choice.value ?? choice.label).trim();
    if (label.length === 0 || value.length === 0) {
      throw new SlackAgentSurfaceError("Each choice needs a label.");
    }
    return {
      label,
      value,
      ...(choice.style === undefined ? {} : { style: choice.style }),
    };
  });
}

function threadKey(input: { teamId: string; channelId: string; threadTs: string }): string {
  return `${input.teamId}\0${input.channelId}\0${input.threadTs}`;
}

/**
 * A session a later step opened, found by the thread when the run itself has no block.
 *
 * The run finishes after that step. Closing the book here is what takes the stop
 * button off the thread.
 *
 * @param input - Team, channel, and thread of the trigger
 * @returns A target for `finishSlackAgentRun`, or undefined when this thread has no open session
 */
export function slackAgentTargetFromOpenBook(input: {
  organizationId: string;
  teamId: string;
  channelId: string;
  threadTs: string;
}): SlackAgentRunTarget | undefined {
  const book = threads.get(threadKey(input));
  if (book === undefined || book.agentClosed) return undefined;
  return {
    organizationId: book.organizationId,
    teamId: book.teamId,
    channelId: book.channelId,
    threadTs: book.threadTs,
    authorId: book.authorId,
    // Close-only target: the run already ended, so nothing is streamed through this block.
    // `none` keeps the closing path from ever mirroring text for a stream it did not open.
    // The step's own stream keeps the mode it was created with.
    block: { display: "timeline", assistant_text: "none" },
  };
}

function requireApi(client: SlackBotClient): SlackAgentApi {
  const api = agentApi(client);
  if (api === undefined) {
    throw new SlackAgentSurfaceError("Slack agent surface is not available.");
  }
  return api;
}

function agentApi(client: SlackBotClient): SlackAgentApi | undefined {
  if (
    client.setAgentSessionStatus === undefined ||
    client.renameAgentSession === undefined ||
    client.startAgentStream === undefined ||
    client.appendAgentStream === undefined ||
    client.stopAgentStream === undefined ||
    client.setSuggestedPrompts === undefined
  ) {
    return undefined;
  }
  return {
    setAgentSessionStatus: client.setAgentSessionStatus.bind(client),
    renameAgentSession: client.renameAgentSession.bind(client),
    startAgentStream: client.startAgentStream.bind(client),
    appendAgentStream: client.appendAgentStream.bind(client),
    stopAgentStream: client.stopAgentStream.bind(client),
    setSuggestedPrompts: client.setSuggestedPrompts.bind(client),
    sendMessage: (input) => client.sendMessage(input),
    ...(client.updateMessage === undefined
      ? {}
      : { updateMessage: client.updateMessage.bind(client) }),
    ...(client.deleteMessage === undefined
      ? {}
      : { deleteMessage: client.deleteMessage.bind(client) }),
  };
}

function refuseOrThrow(result: SlackApiResult): void {
  if (result.ok) return;
  if (result.error !== undefined && TOOL_SOFT_ERRORS.has(result.error)) {
    throw new SlackAgentSurfaceError(`Slack agent surface is not available: ${result.error}.`);
  }
  throw new Error(`Slack API ${result.error ?? "unknown_error"}`);
}

function readAuthorId(triggerContext: unknown): string | undefined {
  if (!isRecord(triggerContext)) return undefined;
  const event = triggerContext["event"];
  if (!isRecord(event)) return undefined;
  const slack = event["slack"];
  if (!isRecord(slack)) return undefined;
  const triggerMessage = slack["trigger_message"];
  if (!isRecord(triggerMessage)) return undefined;
  const author = triggerMessage["author"];
  if (!isRecord(author)) return undefined;
  const id = author["id"];
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

function reportSlackFailure(error: unknown, operation: string, target: SlackAgentRunTarget): void {
  reportFailure(
    error,
    { operation, component: "triggers", provider: "slack" },
    { diagnostic: { teamId: target.teamId, channelId: target.channelId } },
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
