import { z } from "zod";
import type { ProjectConfigurationStore } from "../../configuration/store.js";
import type { CompiledTriggerConfig } from "../../config/index.js";
import type {
  AttachmentCapabilityRegistry,
  AttachmentDescriptor,
} from "../../attachments/capabilities.js";
import { reportFailure } from "../../failures/index.js";
import { agentFailureCard, missingBillingUrl } from "../failure-notice.js";
import {
  isHumanThreadResume,
  isResumableFailedRun,
  reusableRunInputs,
} from "../failed-thread-resume.js";
import { slackFailureBlocks } from "./failure-card.js";
import type { TriggerRunRecord } from "../../db/types.js";
import {
  type ExternalTrigger,
  type TriggerProvider,
  type TriggerProviderMatch,
  type TriggerProviderReactionState,
  type TriggerProviderResult,
} from "../index.js";
import { openingSlackAgentBlock, type SlackAgentBlock } from "./agent-block.js";
import {
  beginSlackAgentRun,
  finishSlackAgentRun,
  slackAgentRunFellBack,
  slackRunDrewCard,
  slackAgentTargetFromOpenBook,
  type SlackAgentRunTarget,
} from "./agent-surface.js";
import { SlackThreadGoneError, type SlackBotClient, type SlackThreadMessage } from "./client.js";
import {
  NormalizedSlackMentionEventSchema,
  SLACK_THREAD_SIGNAL_SOURCE,
  type NormalizedSlackMentionEvent,
} from "./events.js";
import { expandStoredSlackForwards } from "./forwarded-message.js";
import {
  matchSlackTriggers,
  readSlackInvocationParserMessage,
  readSlackPromptBody,
} from "./match.js";
import { declaredOutcome, closingOutcome } from "./outcome.js";
import {
  forgetSlackRunReacted,
  forgetSlackRunReplied,
  slackRunReacted,
  slackRunReplied,
} from "./last-reply.js";
import { message as catalogMessage } from "../../i18n/messages.js";
import {
  addReactionOnce,
  clearReactionMarks,
  closingMarksToClear,
  removeReactionIfPresent,
} from "./react.js";
import { defaultInputs, matchesInputFilters, parseInvocation } from "../invocation.js";
import {
  matchesSlackReactionPlace,
  matchesSlackReactor,
  NormalizedSlackReactionEventSchema,
  requiresBotItem,
  SLACK_REACTION_SOURCE,
  SLACK_REACTION_THREAD_REPLIES,
  slackReactionConversation,
  slackReactionPrompt,
  truncateReactedText,
  type NormalizedSlackReactionEvent,
} from "./reaction.js";

const ReplyGuardContextSchema = z.object({
  event: z.object({
    slack: z.object({
      trigger_message: z.object({
        ts: z.string().min(1),
        channel: z.object({ id: z.string().min(1) }),
        thread: z.object({ ts: z.string().min(1) }).optional(),
      }),
      team: z.object({ id: z.string().min(1) }),
    }),
  }),
});

/**
 * Every source the Slack provider matches. The runtime that swaps provider
 * applications advertises this same list; a name missing there is dropped as
 * `no_trigger_for_source` before this provider runs.
 */
export const SLACK_TRIGGER_EVENT_NAMES = [
  "slack.mention",
  "slack.message",
  SLACK_THREAD_SIGNAL_SOURCE,
  SLACK_REACTION_SOURCE,
] as const;

const SlackThreadSignalSchema = z
  .object({
    type: z.literal("message"),
    teamId: z.string().min(1).optional(),
    channelId: z.string().min(1),
    channelType: z.enum(["channel", "group", "im", "mpim"]).optional(),
    threadTs: z.string().regex(/^\d+\.\d+$/u),
    messageTs: z.string().regex(/^\d+\.\d+$/u),
    text: z.string(),
    authorId: z.string().min(1),
    botId: z.string().optional(),
    subtype: z.string().optional(),
    fromBot: z.boolean().optional(),
  })
  .strict();

export interface SlackAttachmentLocator {
  id: string;
  filename: string;
  content_type: string | null;
  size: number | null;
}

interface SlackThreadContextLocator {
  status: "deferred";
  channel: { id: string };
  thread: { ts: string };
  before: { ts: string };
}

export interface SlackMergeData {
  slack: {
    event_type: "app_mention" | "message" | "reaction";
    event_id: string;
    event_ts: string;
    event_time: number;
    connection_id: string | null;
    team: { id: string };
    app: { id: string };
    /** Slack user of the bot that received the event. This bot executes the automation. */
    bot: { id: string };
    trigger_message: {
      ts: string;
      content: string;
      body: string;
      author: { id: string; username?: string | undefined };
      channel: { id: string };
      thread: { ts: string } | null;
      created_at: string;
      attachments: SlackAttachmentLocator[];
    };
    trigger_thread_context:
      | SlackThreadContextLocator
      | {
          status: "not_applicable";
        };
    /** Present when this event is an app-agent thread, not a channel post. */
    assistant_thread?: true;
    /** Present when the person wrote in a one-to-one direct message. */
    direct_message?: true;
    /**
     * Present on a `slack.reaction` run. `trigger_message` is then the reacted message's place
     * (channel, ts, thread) with the reactor as author, so guardrails and requester checks read it.
     */
    reaction?: SlackReactionMergeData;
  };
}

interface SlackReactionMergeData {
  name: string;
  raw: string;
  reactor: { id: string; name?: string | undefined };
  message: {
    channel: { id: string };
    ts: string;
    /** Root of the thread the reacted message is in. Absent outside a thread or when unread. */
    thread_ts?: string | undefined;
    author: { id: string; name?: string | undefined } | null;
  };
}

interface SlackMergeMessage {
  ts: string;
  content: string;
  author: { id: string };
  channel: { id: string };
  created_at: string;
  attachments: AttachmentDescriptor[];
}

interface SlackContextPayload {
  status: "available" | "incomplete" | "unavailable" | "not_applicable";
  messages: SlackMergeMessage[];
}

export interface SlackMaterializedContext {
  slack: {
    thread: SlackContextPayload;
    /** The message that opened this run, so a prompt can name who asked. */
    trigger_message: {
      ts: string;
      thread: { ts: string } | null;
      text: string;
      author: { id: string; name?: string | undefined };
    };
    event_type: SlackMergeData["slack"]["event_type"];
    /** Present when the person wrote in a one-to-one direct message. */
    direct_message?: true;
    /** `slack.reaction`: the emoji, normalized (`+1`) and as Slack sent it. */
    reaction?: { name: string; raw: string };
    /** `slack.reaction`: the person who reacted. */
    reactor?: { id: string; name?: string | undefined };
    /** `slack.reaction`: the message that received the reaction. */
    reacted_message?: {
      channel: string;
      ts: string;
      thread_ts?: string | undefined;
      author: { id: string; name?: string | undefined } | null;
      text: string;
      permalink: string | null;
    };
  };
}

export interface SlackTriggerContext {
  provider: "slack";
  target: SlackOutputContext;
  event: SlackMergeData;
}

export interface SlackOutputContext {
  provider: "slack";
  organizationId: string;
  teamId: string;
  channelId: string;
  threadTs: string;
  messageTs: string;
  /** Locale of the trigger's system messages. Absent reads as English. */
  locale?: string;
  /** Copied from the first agent step that opted in. Absent when the run keeps the legacy status. */
  slackAgent?: SlackAgentBlock;
}

/**
 * Whether a project has an automation that could take this event.
 *
 * A button click is stored as a channel message, but a mention-only automation owns the clicks
 * on its own cards (matchSlackTriggers hands them to it). Checking only the message source here
 * dropped every click before that rule could run.
 */
function hasTriggerForSource(
  triggers: readonly { on: string }[],
  source: string,
  event: { planDecision?: string | undefined },
): boolean {
  const sources = event.planDecision === undefined ? [source] : ["slack.message", "slack.mention"];
  return triggers.some((candidate) => sources.includes(candidate.on));
}

export function createSlackTriggerProvider(options: {
  configurationStoreForProject: (projectId: string) => ProjectConfigurationStore;
  botUserIdForWorkspace(organizationId: string, teamId: string): Promise<string | undefined>;
  client: SlackBotClient;
  attachments?: AttachmentCapabilityRegistry;
  billingUrlForOrganization?: (organizationId: string) => Promise<string>;
  /**
   * Latest run for a conversation key. Absent keeps a thread reply from resuming a dead run.
   * Tests that only cover interruption omit it.
   */
  findConversationRun?: (projectId: string, key: string) => Promise<TriggerRunRecord | undefined>;
}): TriggerProvider<"slack", SlackTriggerContext, SlackOutputContext, SlackMaterializedContext> {
  async function readRepliesAfterMessage(
    launch: {
      executionId: string;
      organizationId: string;
      providerEventReceiptId: string;
      triggerContext: SlackTriggerContext;
    },
    message: SlackMergeData["slack"]["trigger_message"],
  ): Promise<{
    status: SlackMaterializedContext["slack"]["thread"]["status"];
    messages: SlackMaterializedContext["slack"]["thread"]["messages"];
  }> {
    if (options.client.readThreadMessages === undefined) {
      return { status: "available", messages: [] };
    }
    let history;
    try {
      history = await options.client.readThreadMessages({
        organizationId: launch.organizationId,
        teamId: launch.triggerContext.event.slack.team.id,
        channelId: message.channel.id,
        threadTs: message.ts,
        beforeTs: message.ts,
        afterTs: message.ts,
      });
    } catch (error) {
      reportFailure(
        error,
        { operation: "slack.thread.hydrate", component: "triggers", provider: "slack" },
        {
          diagnostic: {
            teamId: launch.triggerContext.event.slack.team.id,
            channelId: message.channel.id,
          },
        },
      );
      return { status: "available", messages: [] };
    }
    const messages = await Promise.all(
      history.messages
        .filter((item) => item.ts !== message.ts)
        .map(async (item) => ({
          ts: item.ts,
          content: item.content,
          author: item.author,
          channel: message.channel,
          created_at: item.createdAt,
          attachments: await registerAttachments(
            item.attachments,
            launch.providerEventReceiptId,
            launch.organizationId,
            launch.triggerContext.event.slack.team.id,
            launch.triggerContext.event.slack.connection_id,
            launch.executionId,
            options.attachments,
          ),
        })),
    );
    return { status: history.complete ? "available" : "incomplete", messages };
  }

  /**
   * A reply in a thread is not a new case by itself.
   *
   * A trigger that opted into interrupting a live conversation can still stop that
   * conversation. A trigger that names this source without that flag runs its own
   * workflow from the signal, which is how a stage change on a card reaches an
   * automation without an agent. A person answering a thread whose last run failed
   * resumes that trigger. A bot, including the card this app posted, does not.
   */
  async function matchThreadSignal(
    signalEvent: ExternalTrigger,
  ): Promise<TriggerProviderResult<SlackTriggerContext, SlackOutputContext>> {
    const signal = SlackThreadSignalSchema.parse(signalEvent.payload);
    // The routed event's resource is the project route's, often empty. Without the
    // signal's own workspace the bot lookup failed as configuration_unavailable.
    const teamId = signal.teamId ?? signalEvent.resourceId ?? "unknown";
    const botUserId = await options.botUserIdForWorkspace(signalEvent.organizationId, teamId);
    if (botUserId === undefined) return "configuration_unavailable";
    const stored = await options
      .configurationStoreForProject(signalEvent.projectId)
      .getRevision(signalEvent.configurationRevisionId);
    if (stored === undefined) return "configuration_unavailable";
    const event: NormalizedSlackMentionEvent = {
      type: "message",
      id: signalEvent.deliveryId,
      teamId,
      appId: teamId,
      channelId: signal.channelId,
      messageTs: signal.messageTs,
      threadTs: signal.threadTs,
      eventTs: signal.messageTs,
      eventTime: Math.floor(signalEvent.receivedAt.getTime() / 1_000),
      content: signal.text,
      channelType: signal.channelType,
      author: { id: signal.authorId },
      fromBot: signal.fromBot,
      lead: "",
      forwards: [],
      createdAt: signalEvent.receivedAt.toISOString(),
      attachments: [],
    };
    const matched = matchSlackTriggers(
      stored.configuration,
      event,
      botUserId,
      signalEvent.connectionId,
      SLACK_THREAD_SIGNAL_SOURCE,
    );
    const outputContext: SlackOutputContext = {
      provider: "slack",
      organizationId: signalEvent.organizationId,
      teamId,
      channelId: signal.channelId,
      threadTs: signal.threadTs,
      messageTs: signal.messageTs,
    };
    const signalTarget = {
      provider: "slack" as const,
      target: outputContext,
      event: buildSlackMergeData(event, botUserId, signalEvent.connectionId),
    };
    const conversation = {
      key: JSON.stringify(["slack", teamId, signal.channelId, signal.threadTs]),
      label: "Slack thread",
    };
    const interruptMatches = matched
      .filter((match) => match.trigger.filters?.interrupt_active_thread_execution === true)
      .map((match) => ({
        triggerName: match.trigger.name,
        triggerContext: signalTarget,
        outputContext,
        configurationRevisionId: signalEvent.configurationRevisionId,
        hubConfig: stored.configuration,
        conversation,
        invocation: { status: "accepted" as const, prompt: signal.text, inputs: {} },
        interruptOnly: true as const,
      }));
    const workflowMatches: TriggerProviderMatch<SlackTriggerContext, SlackOutputContext>[] = [];
    for (const match of matched) {
      if (match.trigger.filters?.interrupt_active_thread_execution === true) continue;
      const compiledTrigger = stored.configuration.triggers.find(
        (candidate) => candidate.name === match.trigger.name,
      );
      if (compiledTrigger === undefined) {
        throw new Error(`compiled trigger not found: ${match.trigger.name}`);
      }
      const slackAgent = openingSlackAgentBlock(compiledTrigger.steps);
      workflowMatches.push({
        triggerName: match.trigger.name,
        triggerContext: signalTarget,
        outputContext: {
          ...outputContext,
          ...(compiledTrigger.locale === undefined ? {} : { locale: compiledTrigger.locale }),
          ...(slackAgent === undefined ? {} : { slackAgent }),
        },
        configurationRevisionId: stored.revision.id,
        hubConfig: stored.configuration,
        conversation,
        invocation: {
          status: "accepted" as const,
          prompt: signal.text,
          inputs: defaultInputs(compiledTrigger.inputs),
        },
      });
    }
    const resume = await resumeFailedThread(signalEvent, signal, event, botUserId, stored);
    const matches = [...interruptMatches, ...workflowMatches];
    if (matches.length === 0 && resume === undefined) return "trigger_filters_rejected";
    return resume === undefined ? matches : [...matches, resume];
  }

  /**
   * A human reply in a dead thread. The lookup is skipped for bots, so a card
   * posted by this app cannot open another case.
   */
  async function resumeFailedThread(
    signalEvent: ExternalTrigger,
    signal: z.infer<typeof SlackThreadSignalSchema>,
    event: NormalizedSlackMentionEvent,
    botUserId: string,
    stored: { configuration: { triggers: readonly CompiledTriggerConfig[] } },
  ): Promise<TriggerProviderMatch<SlackTriggerContext, SlackOutputContext> | undefined> {
    if (options.findConversationRun === undefined) return undefined;
    if (!isHumanThreadResume(signal)) return undefined;
    const conversation = slackConversation(event);
    const run = await options.findConversationRun(signalEvent.projectId, conversation.key);
    if (!isResumableFailedRun(run)) return undefined;
    const compiled = stored.configuration.triggers.find(
      (candidate) => candidate.name === run.configuredTriggerName,
    );
    if (compiled === undefined) return undefined;
    const slackAgent = openingSlackAgentBlock(compiled.steps);
    const outputContext: SlackOutputContext = {
      provider: "slack",
      organizationId: signalEvent.organizationId,
      teamId: event.teamId,
      channelId: signal.channelId,
      threadTs: signal.threadTs,
      messageTs: signal.messageTs,
      ...(compiled.locale === undefined ? {} : { locale: compiled.locale }),
      ...(slackAgent === undefined ? {} : { slackAgent }),
    };
    return {
      triggerName: compiled.name,
      triggerContext: {
        provider: "slack",
        target: outputContext,
        event: buildSlackMergeData(event, botUserId, signalEvent.connectionId),
      },
      outputContext,
      configurationRevisionId: signalEvent.configurationRevisionId,
      hubConfig: stored.configuration,
      conversation,
      invocation: {
        status: "accepted",
        prompt: signal.text,
        inputs: reusableRunInputs(run.inputs) ?? defaultInputs(compiled.inputs ?? {}),
      },
    };
  }

  /**
   * Name and bot flag of one Slack user. A failed lookup leaves the name out and counts the
   * user as a person: the bot's own user is refused before any lookup.
   */
  async function slackUserProfile(
    organizationId: string,
    teamId: string,
    userId: string,
  ): Promise<{ name?: string | undefined; isBot: boolean }> {
    try {
      if (options.client.lookupUser !== undefined) {
        return (
          (await options.client.lookupUser({ organizationId, teamId, userId })) ?? { isBot: false }
        );
      }
      if (options.client.lookupUserName === undefined) return { isBot: false };
      const name = await options.client.lookupUserName({ organizationId, teamId, userId });
      return { ...(name === undefined ? {} : { name }), isBot: false };
    } catch (error) {
      reportFailure(
        error,
        { operation: "slack.user.lookup", component: "triggers", provider: "slack" },
        { diagnostic: { teamId, userId } },
      );
      return { isBot: false };
    }
  }

  async function readReactedMessage(
    organizationId: string,
    event: { teamId: string; channelId: string; messageTs: string },
  ) {
    if (options.client.readMessage === undefined) return undefined;
    try {
      return await options.client.readMessage({
        organizationId,
        teamId: event.teamId,
        channelId: event.channelId,
        messageTs: event.messageTs,
      });
    } catch (error) {
      reportFailure(
        error,
        { operation: "slack.reaction.message.read", component: "triggers", provider: "slack" },
        { diagnostic: { teamId: event.teamId, channelId: event.channelId } },
      );
      return undefined;
    }
  }

  /**
   * A reaction added to a message. Bots never run it, the bot's own user included.
   *
   * The filters that need no Slack call run first, so a reaction nobody listens for costs
   * nothing. The reacted message is read once: it gives the thread to reply in and, when
   * `item_user` is missing, whether the bot wrote it.
   */
  async function matchReaction(
    trigger: ExternalTrigger,
  ): Promise<TriggerProviderResult<SlackTriggerContext, SlackOutputContext>> {
    const received = NormalizedSlackReactionEventSchema.parse(trigger.payload);
    const botUserId = await options.botUserIdForWorkspace(trigger.organizationId, received.teamId);
    if (botUserId === undefined) return "configuration_unavailable";
    const stored = await options
      .configurationStoreForProject(trigger.projectId)
      .getRevision(trigger.configurationRevisionId);
    if (stored === undefined) return "configuration_unavailable";
    const candidates = stored.configuration.triggers.filter(
      (candidate) => candidate.on === SLACK_REACTION_SOURCE,
    );
    if (candidates.length === 0) return "no_trigger_for_source";
    if (received.reactor.id === botUserId) return "trigger_filters_rejected";
    const placed = candidates.filter((candidate) =>
      matchesSlackReactionPlace(received, candidate.filters, trigger.connectionId),
    );
    if (placed.length === 0) return "trigger_filters_rejected";
    const reactor = await slackUserProfile(
      trigger.organizationId,
      received.teamId,
      received.reactor.id,
    );
    if (reactor.isBot) return "trigger_filters_rejected";
    const event: NormalizedSlackReactionEvent = {
      ...received,
      reactor: {
        id: received.reactor.id,
        ...(reactor.name === undefined ? {} : { username: reactor.name }),
      },
    };
    const allowed = placed.filter((candidate) => matchesSlackReactor(event, candidate.filters));
    if (allowed.length === 0) return "trigger_filters_rejected";
    const message = await readReactedMessage(trigger.organizationId, event);
    const authorId = event.itemUser ?? message?.author.id;
    const accepted = allowed.filter(
      (candidate) => !requiresBotItem(candidate.filters) || authorId === botUserId,
    );
    if (accepted.length === 0) return "trigger_filters_rejected";
    const authorName =
      authorId === undefined
        ? undefined
        : (await slackUserProfile(trigger.organizationId, event.teamId, authorId)).name;
    const author =
      authorId === undefined
        ? undefined
        : { id: authorId, ...(authorName === undefined ? {} : { name: authorName }) };
    const prompt = slackReactionPrompt(event, author);
    return accepted.map((candidate) => {
      const slackAgent = openingSlackAgentBlock(candidate.steps);
      const outputContext: SlackOutputContext = {
        provider: "slack",
        organizationId: trigger.organizationId,
        teamId: event.teamId,
        channelId: event.channelId,
        threadTs: message?.threadTs ?? event.messageTs,
        messageTs: event.messageTs,
        ...(candidate.locale === undefined ? {} : { locale: candidate.locale }),
        ...(slackAgent === undefined ? {} : { slackAgent }),
      };
      return {
        triggerName: candidate.name,
        triggerContext: {
          provider: "slack" as const,
          target: outputContext,
          event: buildSlackReactionMergeData(event, {
            botUserId,
            connectionId: trigger.connectionId,
            prompt,
            threadTs: message?.threadTs,
            author,
          }),
        },
        outputContext,
        configurationRevisionId: stored.revision.id,
        hubConfig: stored.configuration,
        conversation: slackReactionConversation(event),
        invocation: {
          status: "accepted" as const,
          prompt,
          inputs: defaultInputs(candidate.inputs),
        },
      };
    });
  }

  /**
   * The context of a reaction run: what was rated, by whom, and the thread around it.
   *
   * The message is read again here, so the agent sees its current text. The thread keeps the
   * root and the newest {@link SLACK_REACTION_THREAD_REPLIES} replies.
   */
  async function materializeReactionContext(
    launch: {
      executionId: string;
      organizationId: string;
      providerEventReceiptId: string;
      triggerContext: SlackTriggerContext;
    },
    reaction: SlackReactionMergeData,
  ): Promise<SlackMaterializedContext> {
    const event = launch.triggerContext.event.slack;
    const place = {
      teamId: event.team.id,
      channelId: reaction.message.channel.id,
      messageTs: reaction.message.ts,
    };
    const message = await readReactedMessage(launch.organizationId, place);
    const threadTs = message?.threadTs ?? reaction.message.thread_ts;
    const author =
      reaction.message.author ?? (message === undefined ? null : { id: message.author.id });
    const permalink = await readPermalink(launch.organizationId, place);
    const thread = await readReactionThread(launch, place, threadTs ?? place.messageTs);
    return {
      slack: {
        thread,
        ...triggerMessageContext(event),
        reaction: { name: reaction.name, raw: reaction.raw },
        reactor: reaction.reactor,
        reacted_message: {
          channel: place.channelId,
          ts: place.messageTs,
          ...(threadTs === undefined ? {} : { thread_ts: threadTs }),
          author,
          text: truncateReactedText(message?.text ?? ""),
          permalink: permalink ?? null,
        },
      },
    };
  }

  async function readPermalink(
    organizationId: string,
    place: { teamId: string; channelId: string; messageTs: string },
  ): Promise<string | undefined> {
    if (options.client.readPermalink === undefined) return undefined;
    try {
      return await options.client.readPermalink({ organizationId, ...place });
    } catch (error) {
      reportFailure(
        error,
        { operation: "slack.reaction.permalink", component: "triggers", provider: "slack" },
        { diagnostic: { teamId: place.teamId, channelId: place.channelId } },
      );
      return undefined;
    }
  }

  async function readReactionThread(
    launch: {
      executionId: string;
      organizationId: string;
      providerEventReceiptId: string;
      triggerContext: SlackTriggerContext;
    },
    place: { teamId: string; channelId: string },
    threadTs: string,
  ): Promise<SlackMaterializedContext["slack"]["thread"]> {
    if (options.client.readThreadMessages === undefined) {
      return { status: "unavailable", messages: [] };
    }
    let history;
    try {
      history = await options.client.readThreadMessages({
        organizationId: launch.organizationId,
        teamId: place.teamId,
        channelId: place.channelId,
        threadTs,
        // Everything up to now: the replies after the rated message explain the rating too.
        beforeTs: `${String(Math.floor(Date.now() / 1_000) + 60)}.000000`,
      });
    } catch (error) {
      reportFailure(
        error,
        { operation: "slack.thread.hydrate", component: "triggers", provider: "slack" },
        { diagnostic: { teamId: place.teamId, channelId: place.channelId } },
      );
      return { status: "unavailable", messages: [] };
    }
    const [root, ...replies] = history.messages;
    const kept = root === undefined ? [] : [root, ...replies.slice(-SLACK_REACTION_THREAD_REPLIES)];
    const event = launch.triggerContext.event.slack;
    const messages = await Promise.all(
      kept.map(async (item) => ({
        ts: item.ts,
        content: item.content,
        author: item.author,
        channel: { id: place.channelId },
        created_at: item.createdAt,
        attachments: await registerAttachments(
          item.attachments,
          launch.providerEventReceiptId,
          launch.organizationId,
          event.team.id,
          event.connection_id,
          launch.executionId,
          options.attachments,
        ),
      })),
    );
    return { status: history.complete ? "available" : "incomplete", messages };
  }

  return {
    name: "slack",
    eventNames: [...SLACK_TRIGGER_EVENT_NAMES],
    async match(trigger) {
      if (trigger.source === SLACK_THREAD_SIGNAL_SOURCE) {
        return matchThreadSignal(trigger);
      }
      if (trigger.source === SLACK_REACTION_SOURCE) {
        return matchReaction(trigger);
      }
      const rawEvent = await includeReadableForwards(
        NormalizedSlackMentionEventSchema.parse(trigger.payload),
        trigger.organizationId,
        options.client,
      );
      const botUserId = await options.botUserIdForWorkspace(
        trigger.organizationId,
        rawEvent.teamId,
      );
      if (botUserId === undefined) return "configuration_unavailable";
      const stored = await options
        .configurationStoreForProject(trigger.projectId)
        .getRevision(trigger.configurationRevisionId);
      if (stored === undefined) return "configuration_unavailable";
      if (!hasTriggerForSource(stored.configuration.triggers, trigger.source, rawEvent))
        return "no_trigger_for_source";
      const event = needsSlackUsername(stored.configuration.triggers, rawEvent.author.id)
        ? await enrichSlackAuthor(rawEvent, trigger.organizationId, options.client)
        : rawEvent;
      const matchedTriggers = matchSlackTriggers(
        stored.configuration,
        event,
        botUserId,
        trigger.connectionId,
      );
      if (matchedTriggers.length === 0) return "trigger_filters_rejected";
      const matches: TriggerProviderMatch<SlackTriggerContext, SlackOutputContext>[] = [];

      for (const match of matchedTriggers) {
        const compiledTrigger = stored.configuration.triggers.find(
          (candidate) => candidate.name === match.trigger.name,
        );
        if (compiledTrigger === undefined)
          throw new Error(`compiled trigger not found: ${match.trigger.name}`);
        const slackAgent = openingSlackAgentBlock(compiledTrigger.steps);
        const outputContext: SlackOutputContext = {
          provider: "slack",
          organizationId: trigger.organizationId,
          teamId: rawEvent.teamId,
          channelId: rawEvent.channelId,
          threadTs: rawEvent.threadTs ?? rawEvent.messageTs,
          messageTs: rawEvent.messageTs,
          ...(compiledTrigger.locale === undefined ? {} : { locale: compiledTrigger.locale }),
          ...(slackAgent === undefined ? {} : { slackAgent }),
        };
        const triggerContext: SlackTriggerContext = {
          provider: "slack",
          target: outputContext,
          event: buildSlackMergeData(event, botUserId, trigger.connectionId),
        };
        const invocation =
          rawEvent.planDecision === undefined
            ? parseInvocation(
                rawEvent.content,
                compiledTrigger.inputs,
                undefined,
                readSlackInvocationParserMessage(rawEvent, botUserId, compiledTrigger.filters),
              )
            : {
                status: "accepted" as const,
                prompt: rawEvent.content,
                inputs: defaultInputs(compiledTrigger.inputs),
              };
        if (rawEvent.planDecision === undefined && invocation.status === "accepted") {
          if (!matchesInputFilters(invocation.inputs, compiledTrigger.filters?.inputs)) continue;
        }
        if (invocation.status === "rejected") {
          matches.push({
            conversation: slackConversation(rawEvent),
            triggerName: match.trigger.name,
            triggerContext,
            outputContext,
            configurationRevisionId: stored.revision.id,
            hubConfig: stored.configuration,
            invocation,
          });
          continue;
        }
        matches.push({
          conversation: slackConversation(rawEvent),
          triggerName: match.trigger.name,
          triggerContext,
          outputContext,
          configurationRevisionId: stored.revision.id,
          hubConfig: stored.configuration,
          invocation,
        });
      }
      return matches.length === 0 ? "trigger_filters_rejected" : matches;
    },
    async materializeContext(launch): Promise<SlackMaterializedContext> {
      const event = launch.triggerContext.event.slack;
      if (event.reaction !== undefined) {
        return materializeReactionContext(launch, event.reaction);
      }
      const locator = event.trigger_thread_context;
      if (locator.status === "not_applicable") {
        // A channel message has no earlier thread. Show the message that started it,
        // plus replies that arrived after it. A later step, such as one that waits
        // before acting, has to see those replies.
        const message = event.trigger_message;
        const root = {
          ts: message.ts,
          content: message.content,
          author: message.author,
          channel: message.channel,
          created_at: message.created_at,
          attachments: await registerAttachments(
            message.attachments.map((file) => ({
              id: file.id,
              filename: file.filename,
              contentType: file.content_type,
              size: file.size,
            })),
            launch.providerEventReceiptId,
            launch.organizationId,
            event.team.id,
            event.connection_id,
            launch.executionId,
            options.attachments,
          ),
        };
        const later = await readRepliesAfterMessage(launch, message);
        return {
          slack: {
            thread: {
              status: later.status,
              messages: [root, ...later.messages],
            },
            ...triggerMessageContext(event),
          },
        };
      }
      if (options.client.readThreadMessages === undefined) {
        return {
          slack: {
            thread: { status: "unavailable", messages: [] },
            ...triggerMessageContext(event),
          },
        };
      }
      let history;
      try {
        history = await options.client.readThreadMessages({
          organizationId: launch.organizationId,
          teamId: launch.triggerContext.event.slack.team.id,
          channelId: locator.channel.id,
          threadTs: locator.thread.ts,
          beforeTs: locator.before.ts,
        });
      } catch (error) {
        reportFailure(
          error,
          { operation: "slack.thread.hydrate", component: "triggers", provider: "slack" },
          {
            diagnostic: {
              teamId: launch.triggerContext.event.slack.team.id,
              channelId: locator.channel.id,
            },
          },
        );
        return {
          slack: {
            thread: { status: "unavailable", messages: [] },
            ...triggerMessageContext(event),
          },
        };
      }
      const messages = await Promise.all(
        history.messages.map(async (message) => ({
          ts: message.ts,
          content: message.content,
          author: message.author,
          channel: { id: locator.channel.id },
          created_at: message.createdAt,
          attachments: await registerAttachments(
            message.attachments,
            launch.providerEventReceiptId,
            launch.organizationId,
            event.team.id,
            event.connection_id,
            launch.executionId,
            options.attachments,
          ),
        })),
      );
      return {
        slack: {
          thread: {
            status: history.complete ? "available" : "incomplete",
            messages,
          },
          ...triggerMessageContext(event),
        },
      };
    },
    async onAgentExecutionStarted(context, outputContext) {
      try {
        await applyLifecycleReactions(options.client, context, outputContext, "start", undefined);
      } catch (error) {
        reportFailure(
          error,
          { operation: "slack.reaction.start", component: "triggers", provider: "slack" },
          {
            diagnostic: {
              teamId: context.target.teamId,
              channelId: context.target.channelId,
            },
          },
        );
      }
      const target = slackAgentTarget(context, outputContext);
      if (target === undefined) {
        await publishAssistantStatus(
          options.client,
          context,
          ASSISTANT_RUNNING_STATUS,
          outputContext,
        );
        return;
      }
      try {
        const outcome = await beginSlackAgentRun(options.client, target);
        if (outcome === "fallback") {
          await publishAssistantStatus(
            options.client,
            context,
            ASSISTANT_RUNNING_STATUS,
            outputContext,
          );
        }
      } catch (error) {
        reportFailure(
          error,
          {
            operation: "slack.agent.session.start",
            component: "triggers",
            provider: "slack",
          },
          {
            diagnostic: {
              teamId: context.target.teamId,
              channelId: context.target.channelId,
            },
          },
        );
      }
    },
    async onAgentExecutionCompleted(context, outputContext, _result, reactionState, meta) {
      // A run that looked at the message and decided it was not for it (a classifier that ends
      // in silence, a follow-up with nothing to add) has no result to mark. Without this, the
      // "declared nothing" default would put the pending mark on the thread root, over whatever
      // another trigger just cleared or whatever an earlier run left there.
      const silent =
        meta?.executionId !== undefined &&
        declaredOutcome(reactionState) === undefined &&
        !slackRunReplied(meta.executionId) &&
        !slackRunReacted(meta.executionId) &&
        !slackRunDrewCard(meta.executionId);
      await applyBoundaryReactions(
        options.client,
        context,
        outputContext,
        silent ? "silent" : "finish",
        reactionState,
      );
      await finishSlackAgentLifecycle(options.client, context, outputContext, "success");
      // A run that declared `failed` and never wrote to the thread would end in silence: the
      // reaction alone does not tell the person why. Any message, even an unhelpful one, means
      // the thread already has an answer to read.
      if (
        declaredOutcome(reactionState) === "failed" &&
        meta?.executionId !== undefined &&
        !slackRunReplied(meta.executionId)
      ) {
        await failWithNotice(options.client, outputContext ?? context.target, {
          summary: catalogMessage(context.target.locale, "failure.noAnswer"),
          details: "",
        });
      }
      if (meta?.executionId !== undefined) {
        forgetSlackRunReplied(meta.executionId);
        forgetSlackRunReacted(meta.executionId);
      }
      return undefined;
    },
    async onAgentExecutionFailed(context, outputContext, reason, reactionState, meta) {
      await applyBoundaryReactions(
        options.client,
        context,
        outputContext,
        "failure",
        reactionState,
      );
      // Only the person stopping the run is a quiet end: they know already. Every other failure
      // owes the thread one sentence, and the card's warning rows quote that same sentence.
      const quiet = reason === "stopped_by_user" || missingAgentSession(reason);
      const card = quiet
        ? undefined
        : await agentFailureCard(
            reason,
            context.target.organizationId,
            options.billingUrlForOrganization ?? missingBillingUrl,
            {
              locale: context.target.locale,
              ...(meta?.detail === undefined ? {} : { detail: meta.detail }),
            },
          );
      await finishSlackAgentLifecycle(
        options.client,
        context,
        outputContext,
        "failure",
        card?.summary,
      );
      const executionId = meta?.executionId;
      const answered = executionId !== undefined && slackRunReplied(executionId);
      if (executionId !== undefined) forgetSlackRunReplied(executionId);
      // A run that already answered and then lost its session ended well enough for the
      // person: a second "I stopped" would only contradict the answer above it.
      if (card === undefined || (reason === "agent_interrupted" && answered)) return null;
      await failWithNotice(options.client, outputContext ?? context.target, card);
      return null;
    },
    async checkReplyGuard({ execution }) {
      const guard = execution.launchIntent?.replyGuard;
      if (guard === undefined) return { matched: false };
      const parsed = ReplyGuardContextSchema.safeParse(execution.triggerContext);
      if (!parsed.success) return { matched: false };
      const context = parsed.data;
      const message = context.event.slack.trigger_message;
      const threadTs = message.thread?.ts ?? message.ts;
      const afterTs = message.ts;
      const beforeTs = `${Math.floor(Date.now() / 1000) + 60}.000000`;
      if (options.client.readThreadMessages === undefined) return { matched: false };
      let history;
      try {
        history = await options.client.readThreadMessages({
          organizationId: execution.organizationId,
          teamId: context.event.slack.team.id,
          channelId: message.channel.id,
          threadTs,
          beforeTs,
          afterTs,
        });
      } catch {
        return { matched: false };
      }
      const expression = guard.matchesRegex.replace(/^\(\?i\)/u, "");
      const pattern = new RegExp(expression, "iu");
      return {
        matched: history.messages.some((item) => item.ts !== afterTs && pattern.test(item.content)),
      };
    },
    async onMachineTerminated(context, reason, reactionState) {
      await applyBoundaryReactions(
        options.client,
        context,
        context.target,
        "failure",
        reactionState,
      );
      await finishSlackAgentLifecycle(options.client, context, context.target, "failure");
      if (reason === "launch_failed" || reason === "daemon_disconnected") {
        await failWithNotice(
          options.client,
          context.target,
          await agentFailureCard(
            reason,
            context.target.organizationId,
            options.billingUrlForOrganization ?? missingBillingUrl,
            { locale: context.target.locale },
          ),
        );
        return null;
      }
      return reactionState;
    },
  };
}

/**
 * The part of the context that describes the message that opened this run.
 *
 * The hydrated thread stops before that message, so a prompt reading only the thread
 * cannot tell who asked. Everything here comes from the stored event: no Slack call.
 *
 * @param event - Slack merge data stored on the run
 * @returns The trigger message, the event type, and the direct-message flag
 */
function triggerMessageContext(
  event: SlackMergeData["slack"],
): Omit<SlackMaterializedContext["slack"], "thread"> {
  return {
    trigger_message: {
      ts: event.trigger_message.ts,
      thread: event.trigger_message.thread,
      text: event.trigger_message.content,
      author: {
        id: event.trigger_message.author.id,
        ...(event.trigger_message.author.username === undefined
          ? {}
          : { name: event.trigger_message.author.username }),
      },
    },
    event_type: event.event_type,
    ...(event.direct_message === true ? { direct_message: true as const } : {}),
  };
}

/**
 * Replaces a forward with the source message when the bot can read that channel.
 *
 * A private conversation returns nothing. The unfurl already stored on the event stays.
 *
 * @param event - Normalized Slack event
 * @param organizationId - Hub organization that owns the Slack connection
 * @param client - Slack client for the workspace
 * @returns The event, with source text and files when a forward could be opened
 */
async function includeReadableForwards(
  event: NormalizedSlackMentionEvent,
  organizationId: string,
  client: SlackBotClient,
): Promise<NormalizedSlackMentionEvent> {
  if (event.forwards.length === 0 || client.readSharedMessage === undefined) {
    return event;
  }

  const expanded = await expandStoredSlackForwards(event, (locator) => {
    if (client.readSharedMessage === undefined) {
      return Promise.resolve(undefined);
    }

    return client.readSharedMessage({
      organizationId,
      teamId: event.teamId,
      channelId: locator.channelId,
      messageTs: locator.messageTs,
    });
  });

  return {
    ...event,
    content: expanded.content,
    attachments: expanded.files.map((file) => ({
      id: file.id,
      filename: file.name ?? file.title ?? file.id,
      contentType: file.mimetype ?? null,
      size: file.size ?? null,
    })),
  };
}

async function enrichSlackAuthor(
  event: NormalizedSlackMentionEvent,
  organizationId: string,
  client: SlackBotClient,
): Promise<NormalizedSlackMentionEvent> {
  if (client.lookupUserName === undefined) return event;
  try {
    const username = await client.lookupUserName({
      organizationId,
      teamId: event.teamId,
      userId: event.author.id,
    });
    return username === undefined ? event : { ...event, author: { ...event.author, username } };
  } catch (error) {
    reportFailure(
      error,
      { operation: "slack.user.lookup", component: "triggers", provider: "slack" },
      { diagnostic: { teamId: event.teamId, userId: event.author.id } },
    );
    return event;
  }
}

function needsSlackUsername(
  triggers: readonly Pick<CompiledTriggerConfig, "on" | "filters">[],
  authorId: string,
): boolean {
  return triggers.some(
    (candidate) =>
      (candidate.on === "slack.mention" || candidate.on === "slack.message") &&
      candidate.filters?.from_users !== undefined &&
      !candidate.filters.from_users.includes("*") &&
      !candidate.filters.from_users.includes(authorId),
  );
}

const ASSISTANT_RUNNING_STATUS = "is thinking...";

function buildSlackMergeData(
  event: NormalizedSlackMentionEvent,
  botUserId: string,
  connectionId: string | null | undefined,
): SlackMergeData {
  const assistantThread = event.assistantThread === true;
  const threadTs = event.threadTs;
  // The event that opens the app-agent thread is the root. There is no earlier history.
  const openedAssistantThread =
    assistantThread && threadTs !== null && threadTs === event.messageTs;
  return {
    slack: {
      event_type: event.type === "message" ? "message" : "app_mention",
      event_id: event.id,
      event_ts: event.eventTs,
      event_time: event.eventTime,
      connection_id: connectionId ?? null,
      team: { id: event.teamId },
      app: { id: event.appId },
      bot: { id: botUserId },
      trigger_message: {
        ts: event.messageTs,
        content: event.content,
        body: readSlackPromptBody(event, botUserId),
        author: event.author,
        channel: { id: event.channelId },
        thread: threadTs === null ? null : { ts: threadTs },
        created_at: event.createdAt,
        attachments: event.attachments.map((attachment) => ({
          id: attachment.id,
          filename: attachment.filename,
          content_type: attachment.contentType,
          size: attachment.size,
        })),
      },
      trigger_thread_context:
        threadTs === null || openedAssistantThread
          ? { status: "not_applicable" }
          : {
              status: "deferred",
              channel: { id: event.channelId },
              thread: { ts: threadTs },
              before: { ts: event.messageTs },
            },
      ...(assistantThread ? { assistant_thread: true as const } : {}),
      ...(event.channelType === "im" ? { direct_message: true as const } : {}),
    },
  };
}

/**
 * Stored context of a reaction run.
 *
 * `trigger_message` is the place of the reacted message with the reactor as its author: the
 * guardrails read that channel and thread, and the reactor is the person who asked.
 *
 * @param event - Normalized reaction, with the reactor's username when it was looked up
 * @param details - Bot, connection, prompt line, and what the message read told
 * @returns Merge data for the trigger context
 */
function buildSlackReactionMergeData(
  event: NormalizedSlackReactionEvent,
  details: {
    botUserId: string;
    connectionId: string | null | undefined;
    prompt: string;
    threadTs: string | undefined;
    author: { id: string; name?: string | undefined } | undefined;
  },
): SlackMergeData {
  const thread =
    details.threadTs === undefined || details.threadTs === event.messageTs
      ? null
      : { ts: details.threadTs };
  return {
    slack: {
      event_type: "reaction",
      event_id: event.id,
      event_ts: event.eventTs,
      event_time: event.eventTime,
      connection_id: details.connectionId ?? null,
      team: { id: event.teamId },
      app: { id: event.appId },
      bot: { id: details.botUserId },
      trigger_message: {
        ts: event.messageTs,
        content: details.prompt,
        body: details.prompt,
        author: event.reactor,
        channel: { id: event.channelId },
        thread,
        created_at: event.createdAt,
        attachments: [],
      },
      trigger_thread_context: { status: "not_applicable" },
      reaction: {
        name: event.reaction.name,
        raw: event.reaction.raw,
        reactor: {
          id: event.reactor.id,
          ...(event.reactor.username === undefined ? {} : { name: event.reactor.username }),
        },
        message: {
          channel: { id: event.channelId },
          ts: event.messageTs,
          ...(details.threadTs === undefined ? {} : { thread_ts: details.threadTs }),
          author: details.author ?? null,
        },
      },
    },
  };
}

/**
 * The continuation scope for this Slack arrival.
 *
 * A channel uses the thread, or the message that opened it. A direct message uses the
 * conversation itself, so the next line from that person continues the same agent.
 *
 * @param event - Normalized Slack event
 * @returns The conversation key and label stored on the match
 */
function slackConversation(event: NormalizedSlackMentionEvent): { key: string; label: string } {
  const scope = event.channelType === "im" ? event.channelId : (event.threadTs ?? event.messageTs);
  return {
    key: JSON.stringify(["slack", event.teamId, event.channelId, scope]),
    label: event.channelType === "im" ? "Slack direct message" : "Slack thread",
  };
}

/**
 * Sets the app-agent status for this run, then lets the reply use `chat.postMessage`.
 *
 * A token without `assistant:write` is logged by the client and does not block the reply.
 * Status on any other Slack event is left alone.
 *
 * @param client - The workspace bot
 * @param context - Trigger context stored on the run
 * @param status - Short status, or an empty string to clear it
 */
function slackAgentTarget(
  context: SlackTriggerContext,
  outputContext: SlackOutputContext | undefined,
): SlackAgentRunTarget | undefined {
  const source = outputContext?.slackAgent !== undefined ? outputContext : context.target;
  if (source.slackAgent === undefined) return undefined;
  return {
    organizationId: source.organizationId,
    teamId: source.teamId,
    channelId: source.channelId,
    threadTs: source.threadTs,
    authorId: context.event.slack.trigger_message.author.id,
    block: source.slackAgent,
  };
}

/**
 * Closes the agent surface, or the legacy status when this run never opened one.
 *
 * A failure of the new path clears the legacy indicator so "Working..." cannot sit for an hour.
 */
/**
 * Applies the reactions a trigger configured for the execution boundaries.
 * The Hub does this itself so the model cannot forget it. The closing reaction follows
 * the outcome the run declared, never the simple fact that the execution ended.
 *
 * @param client - Workspace bot
 * @param context - Trigger context with the arrival that opened the thread
 * @param outputContext - Output context carrying the configured block
 * @param phase - Which boundary is closing
 * @param reactionState - State the execution carried, with the outcome it declared
 */
async function applyLifecycleReactions(
  client: SlackBotClient,
  context: SlackTriggerContext,
  outputContext: SlackOutputContext | undefined,
  phase: "start" | "finish" | "failure" | "silent",
  reactionState: TriggerProviderReactionState | undefined,
): Promise<void> {
  const target = outputContext ?? context.target;
  const block = outputContext?.slackAgent ?? context.target.slackAgent;
  const reactions = block?.lifecycle_reactions;
  if (reactions === undefined) return;
  const timestamps = new Set([target.threadTs, target.messageTs]);
  const base = {
    organizationId: target.organizationId,
    teamId: target.teamId,
    channelId: target.channelId,
  };
  if (phase === "start") {
    if (reactions.on_start === undefined) return;
    for (const messageTs of timestamps) {
      await addReactionOnce(client, { ...base, messageTs, name: reactions.on_start });
    }
    return;
  }
  if (phase === "silent") {
    // Nothing happened, so no result mark lands. The only thing to undo is the working mark
    // this run's own start put there.
    if (reactions.on_start === undefined) return;
    for (const messageTs of timestamps) {
      await removeReactionIfPresent(client, { ...base, messageTs, name: reactions.on_start });
    }
    return;
  }
  const outcomes = reactions.on_outcome;
  if (outcomes === undefined) return;
  const name = outcomes[closingOutcome(phase, reactionState)];
  const marksToClear = closingMarksToClear({
    onStart: reactions.on_start,
    outcomes,
    keep: name,
  });
  for (const messageTs of timestamps) {
    // The run is not working on this message any more, whatever the closing outcome is,
    // and the closing mark that stays is the one from the run that just finished.
    await clearReactionMarks(client, { ...base, messageTs }, marksToClear, name);
    if (name !== undefined) {
      await addReactionOnce(client, { ...base, messageTs, name });
    }
  }
}

async function applyBoundaryReactions(
  client: SlackBotClient,
  context: SlackTriggerContext,
  outputContext: SlackOutputContext | undefined,
  phase: "finish" | "failure" | "silent",
  reactionState: TriggerProviderReactionState | undefined,
): Promise<void> {
  try {
    await applyLifecycleReactions(client, context, outputContext, phase, reactionState);
  } catch (error) {
    reportFailure(
      error,
      { operation: `slack.reaction.${phase}`, component: "triggers", provider: "slack" },
      { diagnostic: { teamId: context.target.teamId, channelId: context.target.channelId } },
    );
  }
}

async function finishSlackAgentLifecycle(
  client: SlackBotClient,
  context: SlackTriggerContext,
  outputContext: SlackOutputContext | undefined,
  kind: "success" | "failure",
  failureReason?: string,
): Promise<void> {
  // A reaction run never opens a session. The one open in that thread belongs to another run.
  // A step that owns the session opened it where the run's output points, and a new-thread
  // notice moves that output off the trigger thread, so the output thread is looked up first.
  const openBook =
    context.event.slack.reaction === undefined
      ? (openBookAt(context.target.organizationId, outputContext) ??
        openBookAt(context.target.organizationId, context.target))
      : undefined;
  const target = slackAgentTarget(context, outputContext) ?? openBook;
  if (target === undefined || slackAgentRunFellBack(target)) {
    await publishAssistantStatus(client, context, "", outputContext);
    return;
  }
  try {
    await finishSlackAgentRun(client, target, kind, failureReason);
  } catch (error) {
    reportFailure(
      error,
      { operation: "slack.agent.session.finish", component: "triggers", provider: "slack" },
      { diagnostic: { teamId: target.teamId, channelId: target.channelId } },
    );
    if (kind === "failure") await publishAssistantStatus(client, context, "", outputContext);
  }
}

function openBookAt(
  organizationId: string,
  place: { teamId: string; channelId: string; threadTs: string } | undefined,
): SlackAgentRunTarget | undefined {
  if (place === undefined) return undefined;
  return slackAgentTargetFromOpenBook({
    organizationId,
    teamId: place.teamId,
    channelId: place.channelId,
    threadTs: place.threadTs,
  });
}

function missingAgentSession(reason: string): boolean {
  return /session/i.test(reason) && /not found/i.test(reason);
}

async function publishAssistantStatus(
  client: SlackBotClient,
  context: SlackTriggerContext,
  status: string,
  outputContext?: SlackOutputContext,
): Promise<void> {
  if (context.event.slack.assistant_thread !== true) return;
  if (client.setAssistantStatus === undefined) return;
  const target = outputContext ?? context.target;
  try {
    await client.setAssistantStatus({
      organizationId: target.organizationId,
      teamId: target.teamId,
      channelId: target.channelId,
      threadTs: target.threadTs,
      status,
    });
  } catch (error) {
    reportFailure(
      error,
      { operation: "slack.assistant.status", component: "triggers", provider: "slack" },
      { diagnostic: { teamId: target.teamId, channelId: target.channelId } },
    );
  }
}

async function registerAttachments(
  source: SlackThreadMessage["attachments"],
  providerEventReceiptId: string,
  organizationId: string,
  teamId: string,
  connectionId: string | null,
  executionId: string,
  attachments: AttachmentCapabilityRegistry | undefined,
): Promise<AttachmentDescriptor[]> {
  if (source.length === 0) return [];
  if (attachments === undefined) throw new Error("attachment capability unavailable");
  if (connectionId === null) {
    throw new Error("attachment ownership unavailable");
  }
  const references = await Promise.all(
    source.map((file) =>
      attachments.register({
        providerEventReceiptId,
        organizationId,
        connectionId,
        provider: "slack",
        sourceId: file.id,
        locator: { teamId, fileId: file.id },
        filename: file.filename,
        contentType: file.contentType,
        byteSize: file.size,
      }),
    ),
  );
  return references.map((reference) => attachments.materialize(reference, executionId));
}

async function failWithNotice(
  client: SlackBotClient,
  event: SlackOutputContext,
  notice: { summary: string; details: string },
): Promise<void> {
  const locale = event.locale ?? "en";
  try {
    await client.sendMessage({
      organizationId: event.organizationId,
      teamId: event.teamId,
      channelId: event.channelId,
      threadTs: event.threadTs,
      content: notice.summary,
      ...(notice.details.length === 0
        ? {}
        : {
            blocks: slackFailureBlocks({
              summary: notice.summary,
              details: notice.details,
              locale,
              organizationId: event.organizationId,
              expanded: false,
            }),
          }),
    });
  } catch (error) {
    if (!(error instanceof SlackThreadGoneError)) throw error;
    reportFailure(
      error,
      {
        operation: "slack.failure_notice.thread_gone",
        component: "triggers",
        provider: "slack",
      },
      {
        kind: "conflict",
        diagnostic: {
          teamId: event.teamId,
          channelId: event.channelId,
          threadTs: event.threadTs,
        },
      },
    );
  }
}
