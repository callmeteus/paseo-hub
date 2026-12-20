import { randomUUID } from "node:crypto";
import type { Database, AgentExecutionRecord } from "../../db/types.js";
import { CompiledMcpServersSchema, type CompiledMcpServers } from "../schema.js";
import type { HubMcpElicitationAction, HubMcpElicitationRequest } from "../../hub/protocol.js";
import { logger } from "../../logger.js";
import { message, type Locale } from "../../i18n/messages.js";
import { approverPluginReference, lookupApproverIds } from "../../approvers/plugins.js";

/**
 * MCP confirmations a Hub execution is blocked on.
 *
 * A Hub-owned daemon agent that asks for operator input cannot show a card on
 * the daemon: nobody is watching it. The daemon forwards the request, the Hub
 * posts buttons in the conversation that started the run, and the answer the
 * person clicks goes back to the daemon so the MCP call continues.
 *
 * The card is the same block the Hub already uses for a choice: a text, two
 * buttons, and a line replacing them once someone clicks.
 */

/** Default a request stays open: fifteen minutes. */
export const DEFAULT_ELICITATION_TIMEOUT_SECONDS = 15 * 60;

/** Where the card goes: the conversation that triggered the run. */
export type ElicitationTarget =
  | {
      provider: "slack";
      organizationId: string;
      teamId: string;
      channelId: string;
      threadTs: string;
      locale?: string;
    }
  | { provider: "telegram"; organizationId: string; chatId: string; locale?: string };

/** Someone the trigger allows to answer. */
export interface ElicitationApprovers {
  readonly entries: readonly string[];
}

/**
 * The confirmation a person sees.
 *
 * `title` is the first line of the MCP message. Further lines of that opening
 * paragraph stay visible in `body`. Everything after the first blank line, plus
 * the server and the tool, is `details` and stays collapsed until asked for.
 */
export interface ElicitationCardView {
  title: string;
  body: string;
  details: string;
  /** The visible lead, without the command. Notifications and the settled card use this. */
  text: string;
  detailsLabel: string;
  showDetailsLabel: string;
  hideDetailsLabel: string;
}

export interface ElicitationCardInput extends ElicitationCardView {
  target: ElicitationTarget;
  allowLabel: string;
  declineLabel: string;
  requestId: string;
  expanded?: boolean;
}

export interface ElicitationCardSettled {
  target: ElicitationTarget;
  messageTs: string;
  text: string;
  title: string;
  body: string;
  /** Line that replaces the buttons. */
  line: string;
}

/**
 * One provider's way of drawing the card. Slack uses Block Kit, Telegram uses
 * an inline keyboard; everything above this interface is provider-agnostic.
 */
export interface ElicitationCardPoster {
  /** Posts the card and returns the id of the message that holds the buttons. */
  post(input: ElicitationCardInput): Promise<{ messageTs: string } | undefined>;
  /** Replaces the buttons with the outcome line. */
  update(input: ElicitationCardSettled): Promise<void>;
  /** Tells one person, without changing the card, that they cannot answer. */
  notice(input: { target: ElicitationTarget; userId: string; text: string }): Promise<void>;
}

export interface ElicitationClickInput {
  requestId: string;
  decision: "allow" | "decline";
  actor: { id: string; username?: string | undefined };
  locale?: string | undefined;
}

export interface ElicitationClickOutcome {
  target: ElicitationTarget;
  messageTs: string;
  /** The visible lead, so the settled card does not put the command back. */
  text: string;
  title: string;
  body: string;
  line: string;
  /** Notice for a click the policy refused. */
  notice?: string | undefined;
}

interface PendingElicitation extends ElicitationCardView {
  requestId: string;
  /** Identity of the request: same execution, server, tool and message. */
  key: string;
  executionId: string;
  daemonId: string;
  server: string;
  tool: string | null;
  allowLabel: string;
  declineLabel: string;
  expanded: boolean;
  target: ElicitationTarget;
  messageTs: string;
  approvers: ElicitationApprovers;
  poster: ElicitationCardPoster;
  timer: NodeJS.Timeout;
  /** A plugin lookup is in flight. Another click waits until it finishes. */
  resolving: boolean;
  settled: boolean;
  /** The answer every caller waiting on this card receives. */
  answer: Promise<{ action: HubMcpElicitationAction; content?: Record<string, unknown> }>;
  settle: (answer: { action: HubMcpElicitationAction; content?: Record<string, unknown> }) => void;
}

export interface ElicitationHandleInput extends HubMcpElicitationRequest {
  daemonId: string;
}

const posters = new Map<ElicitationTarget["provider"], ElicitationCardPoster>();
const pending = new Map<string, PendingElicitation>();
/**
 * Cards by the request they answer.
 *
 * A model that retries the same tool call with the same arguments and the same
 * idempotency key is asking the same question again. It gets the card that is
 * already on screen instead of a second one; two buttons for one decision is
 * how a person ends up releasing something twice.
 */
const pendingByKey = new Map<string, PendingElicitation>();

/**
 * Requests that ended a little while ago, so a late click is told why nothing happens
 * instead of the button spinning back. Kept in memory and capped; a restart forgets it.
 */
interface ClosedElicitation extends Pick<ElicitationCardView, "text" | "title" | "body"> {
  target: ElicitationTarget;
  messageTs: string;
  locale: Locale | undefined;
  reason: "answered" | "closed";
}
const recentlyClosed = new Map<string, ClosedElicitation>();
const MAX_RECENTLY_CLOSED = 500;

function rememberClosed(entry: PendingElicitation, reason: ClosedElicitation["reason"]): void {
  recentlyClosed.delete(entry.requestId);
  recentlyClosed.set(entry.requestId, {
    target: entry.target,
    messageTs: entry.messageTs,
    text: entry.text,
    title: entry.title,
    body: entry.body,
    locale: localeOf(entry.target),
    reason,
  });
  while (recentlyClosed.size > MAX_RECENTLY_CLOSED) {
    const oldest = recentlyClosed.keys().next().value;
    if (oldest === undefined) break;
    recentlyClosed.delete(oldest);
  }
}
let database: Pick<Database, "findAgentExecutionByDaemonAgent"> | undefined;

/** The provider modules call this once, at registration time. */
export function bindElicitationCards(
  provider: ElicitationTarget["provider"],
  poster: ElicitationCardPoster,
): void {
  posters.set(provider, poster);
}

/** App wiring: the service reads the execution that owns the agent from here. */
export function connectElicitationCards(
  source: Pick<Database, "findAgentExecutionByDaemonAgent"> | undefined,
): void {
  database = source;
}

/** Test hook: forgets bindings, the database, and every open card. */
export function resetElicitationCardsForTests(): void {
  for (const entry of pending.values()) clearTimeout(entry.timer);
  pending.clear();
  pendingByKey.clear();
  recentlyClosed.clear();
  posters.clear();
  database = undefined;
}

/**
 * Identity of one request.
 *
 * The daemon does not send the tool arguments, so the rendered message is the
 * argument the Hub can compare: the MCP server puts the target and the
 * idempotency key in it.
 *
 * @param executionId - Execution that owns the agent
 * @param input - Request the daemon forwarded
 * @returns Key two equivalent requests share
 */
function elicitationKey(executionId: string, input: ElicitationHandleInput): string {
  return [executionId, input.server, input.tool ?? "", input.message].join("\u0000");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function declaredMcpServers(launchIntent: unknown): CompiledMcpServers | undefined {
  const parsed = CompiledMcpServersSchema.safeParse(record(record(launchIntent)?.["mcpServers"]));
  return parsed.success ? parsed.data : undefined;
}

/**
 * Reads the conversation a run came from.
 *
 * @param outputContext - Context the trigger stored for this execution
 * @returns The target, or undefined when the run has no chat to answer in
 */
export function readElicitationTarget(outputContext: unknown): ElicitationTarget | undefined {
  const context = record(outputContext);
  if (context === undefined) return undefined;
  const locale = typeof context["locale"] === "string" ? context["locale"] : undefined;
  if (context["provider"] === "slack") {
    const organizationId = context["organizationId"];
    const teamId = context["teamId"];
    const channelId = context["channelId"];
    const threadTs = context["threadTs"];
    if (
      typeof organizationId !== "string" ||
      typeof teamId !== "string" ||
      typeof channelId !== "string" ||
      typeof threadTs !== "string"
    )
      return undefined;
    return {
      provider: "slack",
      organizationId,
      teamId,
      channelId,
      threadTs,
      ...(locale === undefined ? {} : { locale }),
    };
  }
  if (context["provider"] === "telegram") {
    const chatId = context["chatId"];
    if (typeof chatId !== "string") return undefined;
    const organizationId = context["organizationId"];
    return {
      provider: "telegram",
      organizationId: typeof organizationId === "string" ? organizationId : "",
      chatId,
      ...(locale === undefined ? {} : { locale }),
    };
  }
  return undefined;
}

/**
 * Reads who may release this request.
 *
 * The trigger decides: `mcp_servers.<name>.elicitation.approvers`, with the
 * same entries as `from_users`. Without it, only the person whose message
 * started the run. An empty allowlist is never "anyone".
 *
 * @param launchIntent - Intent stored with the execution
 * @param server - MCP server that asked
 * @param requester - Author of the message that started the run
 */
export function elicitationApprovers(input: {
  launchIntent: unknown;
  server: string;
  requester: { id: string; username?: string | undefined } | undefined;
}): ElicitationApprovers {
  const declared = declaredMcpServers(input.launchIntent)?.[input.server];
  const entries = declared?.elicitation?.approvers;
  if (entries !== undefined && entries.length > 0) return { entries: [...entries] };
  return { entries: input.requester === undefined ? [] : [input.requester.id] };
}

/** Timeout the trigger asks for, clamped to what the daemon will wait. */
export function elicitationTimeoutSeconds(input: {
  launchIntent: unknown;
  server: string;
  daemonTimeoutMs: number;
}): number {
  const configured = declaredMcpServers(input.launchIntent)?.[input.server]?.elicitation
    ?.timeoutSeconds;
  const requested = configured ?? DEFAULT_ELICITATION_TIMEOUT_SECONDS;
  // Answer before the daemon gives up, so its own deadline is the last resort.
  const ceiling = Math.max(30, Math.floor(input.daemonTimeoutMs / 1000) - 30);
  return Math.min(requested, ceiling);
}

/**
 * Reads the author of the message that started the run.
 *
 * @param triggerContext - Context the trigger stored for this execution
 */
export function readRequester(
  triggerContext: unknown,
): { id: string; username?: string | undefined } | undefined {
  const context = record(triggerContext);
  if (context === undefined) return undefined;
  for (const value of Object.values(context)) {
    const provider = record(value);
    const author = record(record(provider?.["trigger_message"])?.["author"]);
    const id = author?.["id"];
    if (typeof id !== "string" || id.length === 0) continue;
    const username = author?.["username"];
    return { id, ...(typeof username === "string" ? { username } : {}) };
  }
  return undefined;
}

/** Names a schema demands that two buttons cannot fill, if any. */
export function requiredElicitationFields(requestedSchema: unknown): string[] {
  const schema = record(requestedSchema);
  const required = schema?.["required"];
  if (!Array.isArray(required)) return [];
  return required.filter((field): field is string => typeof field === "string");
}

/**
 * Whether this person may answer without asking a plugin.
 *
 * `*` opens it to the conversation; otherwise an id or username has to match.
 * An entry shaped as `<plugin>:<argument>` is not a username: only the plugin
 * can grant it, and that happens when the click is settled.
 */
export function mayAnswer(
  approvers: ElicitationApprovers,
  actor: {
    id: string;
    username?: string | undefined;
  },
): boolean {
  const entries = approvers.entries.filter((entry) => approverPluginReference(entry) === undefined);
  if (entries.length === 0) return false;
  if (entries.includes("*")) return true;
  if (entries.includes(actor.id)) return true;
  return actor.username !== undefined && entries.includes(actor.username);
}

function localeOf(target: ElicitationTarget): Locale | undefined {
  return target.locale === "pt-BR" || target.locale === "en" ? target.locale : undefined;
}

/**
 * Answers one forwarded elicitation: posts the card and waits for the click.
 *
 * Every path answers the daemon: accept on release, decline on refusal, on a
 * deadline, and when the request cannot be shown at all.
 */
export async function handleElicitationRequest(
  input: ElicitationHandleInput,
): Promise<{ action: HubMcpElicitationAction; content?: Record<string, unknown> }> {
  const store = database;
  if (store === undefined) return { action: "decline" };
  const execution = await store.findAgentExecutionByDaemonAgent(input.daemonId, input.agentId);
  if (execution === undefined) {
    logger.warn(
      {
        operation: "mcp.elicitation.lookup",
        daemonId: input.daemonId,
        agentId: input.agentId,
        server: input.server,
      },
      "MCP elicitation arrived for an agent no execution owns",
    );
    return { action: "decline" };
  }
  const target = readElicitationTarget(execution.outputContext);
  if (target === undefined) return { action: "decline" };
  const poster = posters.get(target.provider);
  if (poster === undefined) return { action: "decline" };
  const locale = localeOf(target);

  // A repeat of a request still on screen joins that card instead of opening a
  // second one: the person decides once, and both calls get the same answer.
  const key = elicitationKey(execution.id, input);
  const open = pendingByKey.get(key);
  if (open !== undefined && !open.settled) {
    logger.info(
      {
        operation: "mcp.elicitation.reused",
        executionId: execution.id,
        trigger: triggerNameOf(execution),
        server: input.server,
        tool: input.tool,
      },
      "MCP elicitation reused the open card",
    );
    return await open.answer;
  }

  const view = elicitationCardView(input, locale);
  const messageId = input.requestId.length > 0 ? input.requestId : `elicit-${randomUUID()}`;

  const fields = requiredElicitationFields(input.requestedSchema);
  if (fields.length > 0) {
    // A button cannot fill a field, and inventing one would be a lie.
    const refusal = message(locale, "elicitation.requiredFields", { fields: fields.join(", ") });
    await poster
      .post({
        target,
        title: refusal,
        body: "",
        details: "",
        text: refusal,
        detailsLabel: message(locale, "elicitation.details"),
        showDetailsLabel: message(locale, "elicitation.showDetails"),
        hideDetailsLabel: message(locale, "elicitation.hideDetails"),
        allowLabel: message(locale, "elicitation.allow"),
        declineLabel: message(locale, "elicitation.decline"),
        requestId: messageId,
      })
      .catch(() => undefined);
    logElicitation("declined", input, execution, fields);
    return { action: "decline" };
  }

  const posted = await poster
    .post({
      target,
      ...view,
      allowLabel: message(locale, "elicitation.allow"),
      declineLabel: message(locale, "elicitation.decline"),
      requestId: messageId,
    })
    .catch((error: unknown) => {
      logger.warn(
        {
          operation: "mcp.elicitation.post",
          provider: target.provider,
          server: input.server,
          err: error,
        },
        "MCP elicitation card could not be posted",
      );
      return undefined;
    });
  if (posted === undefined) {
    logElicitation("declined", input, execution, ["card_not_posted"]);
    return { action: "decline" };
  }

  const approvers = elicitationApprovers({
    launchIntent: execution.launchIntent,
    server: input.server,
    requester: readRequester(execution.triggerContext),
  });
  const timeoutSeconds = elicitationTimeoutSeconds({
    launchIntent: execution.launchIntent,
    server: input.server,
    daemonTimeoutMs: input.timeoutMs,
  });

  let settle!: (answer: {
    action: HubMcpElicitationAction;
    content?: Record<string, unknown>;
  }) => void;
  const answer = new Promise<{
    action: HubMcpElicitationAction;
    content?: Record<string, unknown>;
  }>((resolve) => {
    settle = resolve;
  });

  const timer = setTimeout(() => {
    const entry = pending.get(messageId);
    if (entry === undefined) return;
    pending.delete(messageId);
    pendingByKey.delete(key);
    entry.settled = true;
    entry.settle({ action: "decline" });
    rememberClosed(entry, "closed");
    void poster
      .update({
        target,
        messageTs: entry.messageTs,
        text: entry.text,
        title: entry.title,
        body: entry.body,
        line: message(locale, "elicitation.expired"),
      })
      .catch((error: unknown) => logCardUpdateFailure(error, entry, "expired"));
    logElicitation("expired", input, execution, []);
  }, timeoutSeconds * 1000);
  // A timer that keeps the process alive while waiting for a person is wrong.
  timer.unref?.();
  const entry: PendingElicitation = {
    requestId: messageId,
    key,
    executionId: execution.id,
    daemonId: input.daemonId,
    server: input.server,
    tool: input.tool,
    ...view,
    allowLabel: message(locale, "elicitation.allow"),
    declineLabel: message(locale, "elicitation.decline"),
    expanded: false,
    target,
    messageTs: posted.messageTs,
    approvers,
    poster,
    timer,
    resolving: false,
    settled: false,
    answer,
    settle,
  };
  pending.set(messageId, entry);
  pendingByKey.set(key, entry);
  logger.info(
    {
      operation: "mcp.elicitation.card",
      executionId: execution.id,
      trigger: triggerNameOf(execution),
      server: input.server,
      tool: input.tool,
      provider: target.provider,
      timeoutSeconds,
      approvers: approvers.entries,
    },
    "MCP elicitation card posted",
  );
  return await answer;
}

/**
 * Closes a card whose MCP call is gone.
 *
 * The daemon drops a call when the client cancels it or the session ends. The
 * card must stop offering a button: the answer would go nowhere, and a person
 * who clicks it believes the work happened.
 *
 * @param requestId - Request the daemon abandoned
 * @param reason - Why the daemon stopped waiting, when it says
 * @returns Nothing.
 */
export function abandonElicitation(requestId: string, reason?: string): void {
  const entry = pending.get(requestId);
  if (entry === undefined || entry.settled) return;
  pending.delete(requestId);
  pendingByKey.delete(entry.key);
  clearTimeout(entry.timer);
  entry.settled = true;
  entry.settle({ action: "cancel" });
  rememberClosed(entry, "closed");
  void entry.poster
    .update({
      target: entry.target,
      messageTs: entry.messageTs,
      text: entry.text,
      title: entry.title,
      body: entry.body,
      line: message(localeOf(entry.target), "elicitation.abandoned"),
    })
    .catch((error: unknown) => logCardUpdateFailure(error, entry, "abandoned"));
  logger.info(
    {
      operation: "mcp.elicitation.abandoned",
      executionId: entry.executionId,
      server: entry.server,
      tool: entry.tool,
      reason: reason ?? null,
      at: new Date().toISOString(),
    },
    "MCP elicitation answered",
  );
}

/**
 * A click on a request that already ended: tell the person why, leave the card alone.
 *
 * @returns A notice for a request that ended a little while ago, or undefined for one never seen
 */
function closedClick(input: ElicitationClickInput): ElicitationClickOutcome | undefined {
  const closed = recentlyClosed.get(input.requestId);
  logger.info(
    {
      operation: "mcp.elicitation.late_click",
      requestId: input.requestId,
      actor: input.actor.id,
      known: closed !== undefined,
    },
    "MCP elicitation clicked after it ended",
  );
  if (closed === undefined) return undefined;
  const locale = closed.locale ?? input.locale;
  return {
    target: closed.target,
    messageTs: closed.messageTs,
    text: closed.text,
    title: closed.title,
    body: closed.body,
    line: "",
    notice: message(
      locale,
      closed.reason === "answered" ? "elicitation.alreadyAnswered" : "elicitation.closed",
    ),
  };
}

function logCardUpdateFailure(
  error: unknown,
  entry: PendingElicitation,
  outcome: "expired" | "abandoned",
): void {
  logger.warn(
    {
      operation: "mcp.elicitation.card_update",
      outcome,
      executionId: entry.executionId,
      error: error instanceof Error ? error.message : String(error),
    },
    "MCP elicitation card could not be updated",
  );
}

/**
 * Applies one click to the card it belongs to.
 *
 * Plugin entries are resolved now, against the platform of the click. An
 * unknown plugin or a thrown error does not grant the click. A literal id,
 * username, or `*` still can.
 *
 * @returns The outcome for the provider to draw, or undefined when the request
 * is unknown (it expired, was answered, or belongs to another deployment)
 */
export async function settleElicitationClick(
  input: ElicitationClickInput,
): Promise<ElicitationClickOutcome | undefined> {
  const entry = pending.get(input.requestId);
  if (entry === undefined) return closedClick(input);
  if (entry.settled || entry.resolving) return undefined;
  const locale = localeOf(entry.target) ?? input.locale;
  let allowed = mayAnswer(entry.approvers, input.actor);
  if (!allowed) {
    entry.resolving = true;
    try {
      allowed = await pluginAllows(entry, input.actor.id);
    } finally {
      entry.resolving = false;
    }
  }
  const current = pending.get(input.requestId);
  if (current === undefined || current.settled) return undefined;
  if (!allowed) {
    logger.info(
      {
        operation: "mcp.elicitation.refused",
        executionId: current.executionId,
        server: current.server,
        tool: current.tool,
        actor: input.actor.id,
        approvers: current.approvers.entries,
      },
      "MCP elicitation click refused",
    );
    return {
      target: current.target,
      messageTs: current.messageTs,
      text: current.text,
      title: current.title,
      body: current.body,
      line: "",
      notice: message(locale, "elicitation.notApprover", {
        approvers: current.approvers.entries.join(", "),
      }),
    };
  }
  pending.delete(input.requestId);
  pendingByKey.delete(entry.key);
  clearTimeout(entry.timer);
  entry.settled = true;
  rememberClosed(entry, "answered");
  const allow = input.decision === "allow";
  entry.settle(allow ? { action: "accept", content: {} } : { action: "decline" });
  logger.info(
    {
      operation: "mcp.elicitation.answer",
      executionId: entry.executionId,
      server: entry.server,
      tool: entry.tool,
      decision: input.decision,
      actor: input.actor.id,
      at: new Date().toISOString(),
    },
    "MCP elicitation answered",
  );
  return {
    target: entry.target,
    messageTs: entry.messageTs,
    text: entry.text,
    title: entry.title,
    body: entry.body,
    line: message(locale, allow ? "elicitation.allowed" : "elicitation.refused", {
      user: actorLabel(input.actor, entry.target),
    }),
  };
}

/**
 * Whether a plugin entry grants this platform id.
 *
 * A missing plugin or a thrown resolve does not grant. The log names the
 * plugin, the argument, and the reason. Successful id lists are not logged.
 *
 * @param entry - The card waiting for a click
 * @param actorId - Id of the person who clicked, on that platform
 * @returns True when one plugin returned this id
 */
async function pluginAllows(entry: PendingElicitation, actorId: string): Promise<boolean> {
  for (const candidate of entry.approvers.entries) {
    const reference = approverPluginReference(candidate);
    if (reference === undefined) continue;
    const resolved = await lookupApproverIds(reference.name, reference.argument, {
      provider: entry.target.provider,
    });
    if (!resolved.ok) {
      logger.warn(
        {
          operation: "mcp.elicitation.approver",
          executionId: entry.executionId,
          server: entry.server,
          tool: entry.tool,
          plugin: reference.name,
          argument: reference.argument,
          provider: entry.target.provider,
          reason: resolved.reason,
        },
        "MCP elicitation approver plugin refused the click",
      );
      continue;
    }
    if (resolved.ids.includes(actorId)) return true;
  }
  return false;
}

/**
 * Opens or closes the technical block without answering the confirmation.
 *
 * @param requestId - The card the person asked to expand
 * @returns The card to redraw, or undefined when it is no longer waiting
 */
export function revealElicitationDetails(
  requestId: string,
): (ElicitationCardInput & { messageTs: string }) | undefined {
  const entry = pending.get(requestId);
  if (entry === undefined || entry.settled) return undefined;
  entry.expanded = !entry.expanded;
  return {
    target: entry.target,
    title: entry.title,
    body: entry.body,
    details: entry.details,
    text: entry.text,
    detailsLabel: entry.detailsLabel,
    showDetailsLabel: entry.showDetailsLabel,
    hideDetailsLabel: entry.hideDetailsLabel,
    allowLabel: entry.allowLabel,
    declineLabel: entry.declineLabel,
    requestId: entry.requestId,
    expanded: entry.expanded,
    messageTs: entry.messageTs,
  };
}

function triggerNameOf(execution: AgentExecutionRecord): string | undefined {
  return execution.launchIntent?.triggerName;
}

/**
 * Splits an elicitation message into the sentence a person reads and the rest.
 *
 * A blank line keeps the whole opening paragraph visible, so a summary can be
 * two lines. Without one, only the first line stays visible.
 *
 * @param raw - Message the MCP server sent
 */
export function splitElicitationMessage(raw: string): {
  title: string;
  body: string;
  technical: string;
} {
  const normalized = raw.replaceAll("\r\n", "\n").trim();
  const blank = normalized.search(/\n[ \t]*\n/u);
  const lead = blank === -1 ? firstLine(normalized) : normalized.slice(0, blank).trim();
  const technical = blank === -1 ? afterFirstLine(normalized) : normalized.slice(blank).trim();
  const newline = lead.indexOf("\n");
  if (newline === -1) return { title: lead, body: "", technical };
  return {
    title: lead.slice(0, newline).trim(),
    body: lead.slice(newline + 1).trim(),
    technical,
  };
}

function firstLine(value: string): string {
  const newline = value.indexOf("\n");
  return newline === -1 ? value : value.slice(0, newline).trim();
}

function afterFirstLine(value: string): string {
  const newline = value.indexOf("\n");
  return newline === -1 ? "" : value.slice(newline + 1).trim();
}

function elicitationCardView(
  input: ElicitationHandleInput,
  locale: Locale | undefined,
): ElicitationCardView {
  const split = splitElicitationMessage(input.message);
  const meta = [message(locale, "elicitation.server", { server: input.server })];
  if (input.tool !== null && input.tool.length > 0) {
    meta.push(message(locale, "elicitation.tool", { tool: input.tool }));
  }
  const details = [split.technical, meta.join("\n")].filter((part) => part.length > 0).join("\n\n");
  const text = [split.title, split.body].filter((part) => part.length > 0).join("\n");
  return {
    title: split.title,
    body: split.body,
    details,
    text,
    detailsLabel: message(locale, "elicitation.details"),
    showDetailsLabel: message(locale, "elicitation.showDetails"),
    hideDetailsLabel: message(locale, "elicitation.hideDetails"),
  };
}

/** Slack mentions the id; Telegram has no mention syntax in the bot text. */
function actorLabel(
  actor: { id: string; username?: string | undefined },
  target: ElicitationTarget,
): string {
  if (target.provider === "slack") return `<@${actor.id}>`;
  return actor.username !== undefined && actor.username.length > 0
    ? `@${actor.username}`
    : actor.id;
}

function logElicitation(
  outcome: "declined" | "expired",
  input: ElicitationHandleInput,
  execution: AgentExecutionRecord,
  detail: readonly string[],
): void {
  logger.info(
    {
      operation: `mcp.elicitation.${outcome}`,
      executionId: execution.id,
      trigger: triggerNameOf(execution),
      server: input.server,
      tool: input.tool,
      detail,
      at: new Date().toISOString(),
    },
    "MCP elicitation answered",
  );
}
