import type { Document } from "yaml";
import { DEFAULT_RECURRENCE } from "../schedule/recurrence.js";
import {
  containsAnyFieldError,
  containsAnyTerms,
  parseSlackMessageField,
  projectMessagePattern,
  slackFiltersFromField,
} from "../slack/text-filter.js";
import type { TriggerDocument } from "./schema.js";
import {
  eventDefinition,
  eventEditsMessage,
  isEditorEvent,
  type EditorEvent,
  type QualifierKey,
  type QualifierValues,
} from "./events.js";
import type { TriggerFormValue } from "./editor.js";

/**
 * Events the form can show together. They share one connection.
 * Each event keeps its own channels, groups, people, bots, direct messages, and message text.
 * A filter the form does not own stays on the document. A pattern the field cannot show stays
 * on that event, and the rest of the trigger stays editable. Two events that disagree on the
 * connection stay in YAML.
 *
 * @param trigger - Parsed trigger document
 * @returns The shared event fields, or why the form cannot open
 */
export function projectEditorEvents(
  trigger: TriggerDocument,
): ({ status: "editable" } & ProjectedEvents) | { status: "yaml_only"; reason: string } {
  const entries = Object.entries(trigger.on);
  if (entries.length === 0) {
    return { status: "yaml_only", reason: "The form supports at least one event." };
  }
  const events: EditorEvent[] = [];
  for (const [event] of entries) {
    if (!isEditorEvent(event)) {
      return { status: "yaml_only", reason: `The form does not support the ${event} event.` };
    }
    events.push(event);
  }
  const [first] = events;
  if (first === undefined) {
    return { status: "yaml_only", reason: "The form supports at least one event." };
  }
  const provider = eventDefinition(first).provider;
  if (events.some((event) => eventDefinition(event).provider !== provider)) {
    return { status: "yaml_only", reason: "The form edits events that share one connection." };
  }
  if (eventDefinition(first).origin === "hub" && events.length > 1) {
    return { status: "yaml_only", reason: "The form supports that event on its own." };
  }
  const definitions = entries.map(([, definition]) => definition);
  const [firstDefinition] = definitions;
  if (firstDefinition === undefined) {
    return { status: "yaml_only", reason: "The form supports at least one event." };
  }
  if (
    definitions.some(
      (definition) => (definition.connection ?? "") !== (firstDefinition.connection ?? ""),
    )
  ) {
    return { status: "yaml_only", reason: "These events use different connections." };
  }
  const message = entries.find(([event]) => event === "slack.message");
  return {
    status: "editable",
    events,
    includeBots: definitions.some((definition) => definition.filters?.include_bots === true),
    directMessages: message?.[1].filters?.direct_messages === true,
    ...readProjectedEventFields(entries),
  };
}

/**
 * People, places, and message text copied off each event the form can edit.
 *
 * @param entries - Event name and definition pairs from the document
 * @returns The per-event fields
 */
function readProjectedEventFields(
  entries: [string, TriggerDocument["on"][string]][],
): Pick<
  ProjectedEvents,
  | "eventUsers"
  | "regex"
  | "eventChannels"
  | "eventGroups"
  | "eventIncludeBots"
  | "eventDirectMessages"
  | "eventQualifiers"
  | "patternMode"
  | "patternLocked"
> {
  const eventUsers: Partial<Record<EditorEvent, string>> = {};
  const regex: Partial<Record<EditorEvent, string>> = {};
  const eventChannels: Partial<Record<EditorEvent, string>> = {};
  const eventGroups: Partial<Record<EditorEvent, string>> = {};
  const eventIncludeBots: Partial<Record<EditorEvent, boolean>> = {};
  const eventDirectMessages: Partial<Record<EditorEvent, boolean>> = {};
  const eventQualifiers: Partial<Record<EditorEvent, QualifierValues>> = {};
  const patternMode: Partial<Record<EditorEvent, "all" | "any">> = {};
  const patternLocked: Partial<Record<EditorEvent, boolean>> = {};
  for (const [event, definition] of entries) {
    if (!isEditorEvent(event)) continue;
    eventUsers[event] = definition.filters?.from_users?.join(", ") ?? "*";
    eventChannels[event] = definition.filters?.channels?.join(", ") ?? "";
    eventGroups[event] = definition.filters?.groups?.join(", ") ?? "";
    eventIncludeBots[event] = definition.filters?.include_bots === true;
    eventDirectMessages[event] = definition.filters?.direct_messages === true;
    eventQualifiers[event] = readQualifiers(event, definition.filters);
    if (!eventEditsMessage(event)) continue;
    const pattern = projectMessagePattern(definition.filters);
    regex[event] = pattern.text;
    patternMode[event] = pattern.mode;
    if (pattern.locked) patternLocked[event] = true;
  }
  return {
    eventUsers,
    regex,
    eventChannels,
    eventGroups,
    eventIncludeBots,
    eventDirectMessages,
    eventQualifiers,
    patternMode,
    patternLocked,
  };
}

/** People and message text the form keeps per event. */
export interface ProjectedEvents {
  events: EditorEvent[];
  includeBots: boolean;
  /** `slack.message` also runs for a one-to-one direct message. */
  directMessages: boolean;
  eventUsers: Partial<Record<EditorEvent, string>>;
  /** Channel ids for one event, comma-separated. Empty listens to every channel. */
  eventChannels: Partial<Record<EditorEvent, string>>;
  /** Telegram group ids for one event, comma-separated. Empty listens to every group. */
  eventGroups: Partial<Record<EditorEvent, string>>;
  /** Whether each event runs for messages from other apps. Absent reads as off. */
  eventIncludeBots: Partial<Record<EditorEvent, boolean>>;
  /** Whether each event runs for a one-to-one direct message. Absent reads as off. */
  eventDirectMessages: Partial<Record<EditorEvent, boolean>>;
  /** Qualifier values stored on each event. The primary event also uses `qualifiers`. */
  eventQualifiers: Partial<Record<EditorEvent, QualifierValues>>;
  /**
   * One message item per line. A line that starts with `regex:` is an expression.
   * Any other line is literal text. Empty when that event does not filter on text.
   */
  regex: Partial<Record<EditorEvent, string>>;
  /** `any` matches when one line matches. `all` matches when every line matches. */
  patternMode: Partial<Record<EditorEvent, "all" | "any">>;
  /** The event's pattern stays on the document. The field is not edited. */
  patternLocked: Partial<Record<EditorEvent, boolean>>;
}

/**
 * Cursor Fast as the form stores it. Missing means Off, because a new run sends that unless the
 * workflow asks for Fast.
 *
 * @param agent - Compiled agent that is not an agent choice
 * @returns `"true"`, `"false"`, or empty when the provider is not Cursor
 */
export function cursorFastValue(
  agent: Extract<
    Extract<TriggerDocument["run"], { agent: unknown }>["agent"],
    { provider: string }
  >,
): string {
  if (agent.provider !== "cursor") return "";
  return agent.features?.["fast"] === "true" ? "true" : "false";
}

/**
 * One event block the form writes when it creates a document from scratch.
 *
 * @param value - Current form
 * @param event - Event this block belongs to
 * @returns The `on` entry for that event
 */
export function formEventDefinition(
  value: TriggerFormValue,
  event: EditorEvent,
): TriggerDocument["on"][string] {
  if (event === "schedule.tick") return { recurrence: value.recurrence ?? DEFAULT_RECURRENCE };
  if (event === "webhook.received") {
    return { filters: { webhook_secret: value.webhookSecret.trim() } };
  }
  if (eventDefinition(event).origin === "hub") return {};
  const channels =
    eventDefinition(event).provider === "slack"
      ? commaSeparated(eventChannelText(value, event))
      : [];
  const groups =
    eventDefinition(event).provider === "telegram"
      ? commaSeparated(eventGroupText(value, event))
      : [];
  return {
    ...(blankToUndefined(value.connection) === undefined
      ? {}
      : { connection: value.connection.trim() }),
    filters: {
      from_users: users(eventAudience(value, event)),
      ...authoredQualifiers(value, event),
      ...messageFilters(value, event),
      ...(channels.length === 0 ? {} : { channels }),
      ...(groups.length === 0 ? {} : { groups }),
      ...(eventEditsMessage(event) && eventBots(value, event) ? { include_bots: true } : {}),
      ...(eventEditsMessage(event) && eventDirect(value, event) ? { direct_messages: true } : {}),
    },
  };
}

/**
 * Writes one event the form owns. Qualifiers that belonged to the previous event and do not
 * belong to this one are removed, so renaming an event does not keep the old label.
 *
 * @param document - YAML document being patched
 * @param event - Event to write
 * @param value - Current form
 * @param retiredQualifiers - Qualifier keys the previous events used
 * @returns Nothing.
 */
export function writeEvent(
  document: Document,
  event: EditorEvent,
  value: TriggerFormValue,
  retiredQualifiers: readonly QualifierKey[],
): void {
  if (eventDefinition(event).origin === "hub") {
    deleteIfPresent(document, ["on", event, "connection"]);
    deleteIfPresent(document, ["on", event, "filters", "from_users"]);
  } else {
    writeConnection(document, event, value.connection);
    setIfChanged(
      document,
      ["on", event, "filters", "from_users"],
      users(eventAudience(value, event)),
    );
  }
  setOptional(
    document,
    ["on", event, "recurrence"],
    event === "schedule.tick" ? (value.recurrence ?? DEFAULT_RECURRENCE) : undefined,
  );
  if (event === "schedule.tick") deleteIfPresent(document, ["on", event, "filters"]);
  if (eventDefinition(event).provider === "slack") {
    const channels = commaSeparated(eventChannelText(value, event));
    setOptional(
      document,
      ["on", event, "filters", "channels"],
      channels.length === 0 ? undefined : channels,
    );
  }
  if (eventDefinition(event).provider === "telegram") {
    const groups = commaSeparated(eventGroupText(value, event));
    setOptional(
      document,
      ["on", event, "filters", "groups"],
      groups.length === 0 ? undefined : groups,
    );
  }
  if (eventEditsMessage(event)) {
    writeBooleanFlag(document, ["on", event, "filters", "include_bots"], eventBots(value, event));
    writeBooleanFlag(
      document,
      ["on", event, "filters", "direct_messages"],
      eventDirect(value, event),
    );
    writeSlackMessageField(document, event, value);
  } else {
    deleteIfPresent(document, ["on", event, "filters", "regex"]);
    deleteIfPresent(document, ["on", event, "filters", "text"]);
  }
  setOptional(
    document,
    ["on", event, "filters", "webhook_secret"],
    event === "webhook.received" ? value.webhookSecret.trim() : undefined,
  );
  const qualifiers = authoredQualifiers(value, event);
  const qualifierKeys = new Set<QualifierKey>([
    ...retiredQualifiers,
    ...eventDefinition(event).qualifiers.map((qualifier) => qualifier.key),
  ]);
  for (const key of qualifierKeys) {
    setOptional(document, ["on", event, "filters", key], qualifiers[key]);
  }
}

/**
 * Events the form is editing. `event` stays the primary. A stale `events` list that does not
 * contain it means the caller changed the primary and the extra events no longer apply.
 *
 * @param value - Current form
 * @returns The primary event first, then the others
 */
export function selectedTriggerEvents(value: TriggerFormValue): EditorEvent[] {
  if (value.events.length === 0 || !value.events.includes(value.event)) return [value.event];
  return [value.event, ...value.events.filter((event) => event !== value.event)];
}

/**
 * Adds or removes one event that shares the trigger's connection.
 * The first event stays, because the form always has a primary event.
 *
 * @param value - Current form
 * @param event - Event to add or remove
 * @param selected - Whether that event should run the automation
 * @returns The form with the event list updated
 */
export function toggleTriggerEvent(
  value: TriggerFormValue,
  event: EditorEvent,
  selected: boolean,
): TriggerFormValue {
  const current = selectedTriggerEvents(value);
  let next = current.filter((item) => item !== event);
  if (selected) next = current.includes(event) ? current : [...current, event];
  const events = next.length === 0 ? [value.event] : next;
  const primary = events[0] ?? value.event;
  const eventUsers = { ...value.eventUsers };
  const regex = { ...value.regex };
  const eventChannels = { ...value.eventChannels };
  const eventGroups = { ...value.eventGroups };
  const eventIncludeBots = { ...value.eventIncludeBots };
  const eventDirectMessages = { ...value.eventDirectMessages };
  const eventQualifiers = { ...value.eventQualifiers };
  const patternMode = { ...value.patternMode };
  const patternLocked = { ...value.patternLocked };
  // A newly checked event starts with the primary audience and channel list. Its text filter stays empty.
  if (selected && !current.includes(event)) {
    eventUsers[event] = value.allowedUsers;
    eventChannels[event] = eventChannelText(value, value.event);
    eventGroups[event] = eventGroupText(value, value.event);
    eventIncludeBots[event] = eventBots(value, value.event);
    eventDirectMessages[event] = eventDirect(value, value.event);
    eventQualifiers[event] = { ...(value.eventQualifiers?.[value.event] ?? value.qualifiers) };
    patternMode[event] = "all";
  }
  if (!selected) {
    delete eventUsers[event];
    delete regex[event];
    delete eventChannels[event];
    delete eventGroups[event];
    delete eventIncludeBots[event];
    delete eventDirectMessages[event];
    delete eventQualifiers[event];
    delete patternMode[event];
    delete patternLocked[event];
  }
  // The primary audience is `allowedUsers`. Promote the next event's own list when it takes over.
  const allowedUsers =
    primary === value.event ? value.allowedUsers : (eventUsers[primary] ?? value.allowedUsers);
  if (primary !== value.event) eventUsers[primary] = allowedUsers;
  const channels = eventChannelText({ ...value, event: primary, eventChannels }, primary);
  const groups = eventGroupText({ ...value, event: primary, eventGroups }, primary);
  return {
    ...value,
    event: primary,
    events,
    allowedUsers,
    channels,
    groups,
    eventUsers,
    eventChannels,
    eventGroups,
    eventIncludeBots,
    eventDirectMessages,
    eventQualifiers,
    patternMode,
    patternLocked,
    regex,
  };
}

/**
 * Channel ids one event listens to. Empty listens to every channel.
 *
 * @param value - Current form
 * @param event - Event being read or written
 * @returns Comma-separated channel ids
 */
export function eventChannelText(value: TriggerFormValue, event: EditorEvent): string {
  return value.eventChannels?.[event] ?? value.channels;
}

/**
 * Group ids one event listens to. Empty listens to every group.
 *
 * @param value - Current form
 * @param event - Event being read or written
 * @returns Comma-separated group ids
 */
export function eventGroupText(value: TriggerFormValue, event: EditorEvent): string {
  return value.eventGroups?.[event] ?? value.groups ?? "";
}

/**
 * Sets the groups one event listens to.
 *
 * @param value - Current form
 * @param event - Event whose groups change
 * @param groups - Comma-separated group ids, or empty for every group
 * @returns The form with that list stored
 */
export function setEventGroups(
  value: TriggerFormValue,
  event: EditorEvent,
  groups: string,
): TriggerFormValue {
  const eventGroups = { ...value.eventGroups, [event]: groups };
  if (event !== value.event) return { ...value, eventGroups };
  return { ...value, groups, eventGroups };
}

/**
 * Whether one event runs for messages from other apps.
 *
 * @param value - Current form
 * @param event - Event being read
 * @returns True when that event includes bot messages
 */
export function eventBots(value: TriggerFormValue, event: EditorEvent): boolean {
  const stored = value.eventIncludeBots?.[event];
  if (stored !== undefined) return stored;
  return event === "slack.message" ? value.includeBots : false;
}

/**
 * Sets whether one event runs for messages from other apps.
 *
 * @param value - Current form
 * @param event - Event whose bot filter changes
 * @param includeBots - Whether messages from other apps run the automation
 * @returns The form with that filter stored
 */
export function setEventBots(
  value: TriggerFormValue,
  event: EditorEvent,
  includeBots: boolean,
): TriggerFormValue {
  const eventIncludeBots = { ...value.eventIncludeBots, [event]: includeBots };
  if (event !== "slack.message") return { ...value, eventIncludeBots };
  return { ...value, includeBots, eventIncludeBots };
}

/**
 * Whether one event runs for a one-to-one direct message.
 *
 * @param value - Current form
 * @param event - Event being read
 * @returns True when that event includes direct messages
 */
export function eventDirect(value: TriggerFormValue, event: EditorEvent): boolean {
  const stored = value.eventDirectMessages?.[event];
  if (stored !== undefined) return stored;
  return event === "slack.message" ? value.directMessages === true : false;
}

/**
 * Sets whether one event runs for a one-to-one direct message.
 *
 * @param value - Current form
 * @param event - Event whose direct-message filter changes
 * @param directMessages - Whether a one-to-one message runs the automation
 * @returns The form with that filter stored
 */
export function setEventDirect(
  value: TriggerFormValue,
  event: EditorEvent,
  directMessages: boolean,
): TriggerFormValue {
  const eventDirectMessages = { ...value.eventDirectMessages, [event]: directMessages };
  if (event !== "slack.message") return { ...value, eventDirectMessages };
  return { ...value, directMessages, eventDirectMessages };
}

/**
 * Sets the channels one event listens to.
 *
 * @param value - Current form
 * @param event - Event whose channels change
 * @param channels - Comma-separated channel ids, or empty for every channel
 * @returns The form with that list stored
 */
export function setEventChannels(
  value: TriggerFormValue,
  event: EditorEvent,
  channels: string,
): TriggerFormValue {
  const eventChannels = { ...value.eventChannels, [event]: channels };
  if (event !== value.event) return { ...value, eventChannels };
  return { ...value, channels, eventChannels };
}

/**
 * People one event listens to. The primary event uses `allowedUsers`. Another event uses its own
 * list when the form has one, and otherwise the primary list.
 *
 * @param value - Current form
 * @param event - Event being read or written
 * @returns Comma-separated user ids, or `*` for everyone
 */
export function eventAudience(value: TriggerFormValue, event: EditorEvent): string {
  if (event === value.event) return value.allowedUsers;
  return value.eventUsers?.[event] ?? value.allowedUsers;
}

/**
 * Sets the people one event listens to.
 *
 * @param value - Current form
 * @param event - Event whose audience changes
 * @param audience - Comma-separated user ids, or `*` for everyone
 * @returns The form with that audience stored
 */
export function setEventAudience(
  value: TriggerFormValue,
  event: EditorEvent,
  audience: string,
): TriggerFormValue {
  const eventUsers = { ...value.eventUsers, [event]: audience };
  if (event !== value.event) return { ...value, eventUsers };
  return { ...value, allowedUsers: audience, eventUsers };
}

/**
 * Gives every selected event the same audience.
 *
 * @param value - Current form
 * @param audience - Comma-separated user ids, or `*` for everyone
 * @returns The form with one shared audience
 */
export function setSharedAudience(value: TriggerFormValue, audience: string): TriggerFormValue {
  const eventUsers = { ...value.eventUsers };
  for (const event of selectedTriggerEvents(value)) eventUsers[event] = audience;
  return { ...value, allowedUsers: audience, eventUsers };
}

/**
 * Sets the message items one Slack event must match.
 *
 * @param value - Current form
 * @param event - Event whose text filter changes
 * @param expressions - One item per line. A line that starts with `regex:` is an expression.
 * Any other line is literal text. Empty when the event does not filter on text.
 * @returns The form with that list stored
 */
export function setEventRegex(
  value: TriggerFormValue,
  event: EditorEvent,
  expressions: string,
): TriggerFormValue {
  return { ...value, regex: { ...value.regex, [event]: expressions } };
}

/**
 * Sets whether one event matches every line or any line.
 *
 * @param value - Current form
 * @param event - Event whose pattern mode changes
 * @param mode - `all` requires every line. `any` requires one line.
 * @returns The form with that mode stored
 */
export function setEventPatternMode(
  value: TriggerFormValue,
  event: EditorEvent,
  mode: "all" | "any",
): TriggerFormValue {
  return { ...value, patternMode: { ...value.patternMode, [event]: mode } };
}

/**
 * Why a message pattern cannot be saved, when it cannot.
 *
 * @param value - Current form
 * @returns The message, or undefined when every editable pattern is usable
 */
export function messagePatternError(value: TriggerFormValue): string | undefined {
  for (const event of selectedTriggerEvents(value)) {
    if (!eventEditsMessage(event) || value.patternLocked?.[event] === true) continue;
    const field = value.regex?.[event];
    if ((value.patternMode?.[event] ?? "all") === "any") {
      const reason = containsAnyFieldError(field);
      if (reason !== undefined) return reason;
      continue;
    }
    try {
      slackFiltersFromField(field);
    } catch (cause) {
      return cause instanceof Error ? cause.message : "Invalid message pattern.";
    }
  }
  return undefined;
}

/**
 * Replaces a YAML node only when the new value differs, so comments on untouched nodes stay.
 *
 * @param document - YAML document being patched
 * @param path - Node path
 * @param value - Next value
 * @returns Nothing.
 */
export function setIfChanged(
  document: Document,
  path: readonly (string | number)[],
  value: unknown,
): void {
  if (JSON.stringify(document.getIn(path)) !== JSON.stringify(value)) document.setIn(path, value);
}

/**
 * Writes a value, or deletes the node when the form has nothing to store there.
 *
 * @param document - YAML document being patched
 * @param path - Node path
 * @param value - Next value, or undefined to remove it
 * @returns Nothing.
 */
export function setOptional(
  document: Document,
  path: readonly (string | number)[],
  value: unknown,
): void {
  if (value === undefined) deleteIfPresent(document, path);
  else setIfChanged(document, path, value);
}

/**
 * Deletes a node that exists. A missing node is left alone.
 *
 * @param document - YAML document being patched
 * @param path - Node path
 * @returns Nothing.
 */
export function deleteIfPresent(document: Document, path: readonly (string | number)[]): void {
  if (document.hasIn(path)) document.deleteIn(path);
}

/**
 * Removes a map that the form just emptied, such as `features` after Fast is cleared.
 *
 * @param document - YAML document being patched
 * @param path - Map path
 * @returns Nothing.
 */
export function clearEmptyMap(document: Document, path: readonly string[]): void {
  const value = document.getIn(path, true);
  if (!isEmptyMap(value)) return;
  deleteIfPresent(document, path);
}

/**
 * Splits a comma-separated field. Blank entries are dropped.
 *
 * @param value - Field text
 * @returns Trimmed entries
 */
export function commaSeparated(value: string): string[] {
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/**
 * Message items one Slack or Telegram event requires.
 *
 * @param value - Current form
 * @param event - Event being written
 * @returns The filter keys that event should store, or nothing for other providers
 */
function messageFilters(
  value: TriggerFormValue,
  event: EditorEvent,
): {
  text?: ReturnType<typeof slackFiltersFromField>["text"];
  regex?: string[];
  contains_any?: string[];
} {
  if (!eventEditsMessage(event) || value.patternLocked?.[event] === true) return {};
  const field = value.regex?.[event];
  if ((value.patternMode?.[event] ?? "all") === "any") {
    const terms = containsAnyTerms(field);
    return terms.length === 0 ? {} : { contains_any: terms };
  }
  return slackFiltersFromField(field);
}

/**
 * Writes the message pattern for one Slack or Telegram event.
 *
 * A field that still describes the stored pattern is left alone, so a save that did not edit
 * the message keeps `regex`, `text`, or `contains_any`. A pattern the field cannot show is
 * left alone as well. A changed field writes `contains_any` when any line matches, and writes
 * `regex` or `text` when every line has to match.
 *
 * @param document - YAML document being patched
 * @param event - Event to write
 * @param value - Current form
 * @returns Nothing.
 */
function writeSlackMessageField(
  document: Document,
  event: EditorEvent,
  value: TriggerFormValue,
): void {
  const filters = readFilters(document, event);
  const projected = projectMessagePattern(filters);
  if (projected.locked || value.patternLocked?.[event] === true) return;
  const field = value.regex?.[event] ?? "";
  const mode = value.patternMode?.[event] ?? projected.mode;
  if (sameMessagePattern(field, mode, projected)) return;
  const textPath = ["on", event, "filters", "text"] as const;
  const regexPath = ["on", event, "filters", "regex"] as const;
  const anyPath = ["on", event, "filters", "contains_any"] as const;
  if (mode === "any") {
    const terms = containsAnyTerms(field);
    setOptional(document, textPath, undefined);
    setOptional(document, regexPath, undefined);
    setOptional(document, anyPath, terms.length === 0 ? undefined : terms);
  } else {
    const written = slackFiltersFromField(field);
    setOptional(document, textPath, written.text);
    setOptional(document, regexPath, written.regex);
    setOptional(document, anyPath, undefined);
  }
  deleteIfPresent(document, ["on", event, "filters", "pattern"]);
  deleteIfPresent(document, ["on", event, "filters", "contains"]);
  deleteIfPresent(document, ["on", event, "filters", "contains_all"]);
}

/**
 * Event filters as plain JSON.
 *
 * @param document - YAML document being read
 * @param event - Event whose filters to read
 * @returns The filter map, or an empty map when the event has none
 */
function readFilters(document: Document, event: EditorEvent): Record<string, unknown> {
  const value = storedFilterValue(document.getIn(["on", event, "filters"]));
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  const record: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) record[key] = entry;
  return record;
}

/**
 * Writes a connection, or leaves an omitted one omitted.
 *
 * @param document - YAML document being patched
 * @param event - Event to write
 * @param connection - Connection slug, or blank when the event has none
 * @returns Nothing.
 */
function writeConnection(document: Document, event: EditorEvent, connection: string): void {
  const path = ["on", event, "connection"] as const;
  const next = blankToUndefined(connection);
  const current = storedFilterValue(document.getIn(path));
  const currentText = typeof current === "string" ? current : undefined;
  if (currentText === next) return;
  setOptional(document, path, next);
}

/**
 * Writes a boolean filter without turning an omitted flag into `false`, or an explicit
 * `false` into an omission, when the form did not change it.
 *
 * @param document - YAML document being patched
 * @param path - Filter path
 * @param next - Whether the form has the flag on
 * @returns Nothing.
 */
function writeBooleanFlag(document: Document, path: readonly string[], next: boolean): void {
  const current = storedFilterValue(document.getIn(path));
  if (next) {
    if (current === true) return;
    setIfChanged(document, path, true);
    return;
  }
  if (current === true) deleteIfPresent(document, path);
}

/**
 * A YAML node as plain JSON. `getIn` returns a YAML sequence, which is not a JavaScript array.
 *
 * @param value - Node from the document, or undefined when the path is missing
 * @returns The JSON value, or undefined when the node is missing
 */
function storedFilterValue(value: unknown): unknown {
  if (value === undefined) return undefined;
  const encoded = JSON.stringify(value);
  if (encoded === undefined) return undefined;
  const parsed: unknown = JSON.parse(encoded);
  return parsed;
}

/**
 * Whether the message field still describes the clauses the document already stores.
 *
 * @param field - Current field text
 * @param projected - Field text read from the document
 * @returns True when a save should leave `text` and `regex` untouched
 */
function sameSlackMessageField(field: string | undefined, projected: string): boolean {
  return (
    JSON.stringify(parseSlackMessageField(field ?? "")) ===
    JSON.stringify(parseSlackMessageField(projected))
  );
}

/**
 * Whether the message field still describes the pattern the document already stores.
 *
 * @param field - Current field text
 * @param mode - Current match mode
 * @param projected - Pattern read from the document
 * @returns True when a save should leave the pattern keys untouched
 */
function sameMessagePattern(
  field: string,
  mode: "all" | "any",
  projected: ReturnType<typeof projectMessagePattern>,
): boolean {
  if (mode !== projected.mode) return false;
  if (mode === "any") {
    return (
      JSON.stringify(containsAnyTerms(field)) === JSON.stringify(containsAnyTerms(projected.text))
    );
  }
  return sameSlackMessageField(field, projected.text);
}

/**
 * People a Slack or GitHub event listens to. An empty field means everyone.
 *
 * @param value - Comma-separated user ids
 * @returns User ids, or `["*"]` when the field is blank
 */
export function users(value: string): string[] {
  const values = commaSeparated(value);
  return values.length === 0 ? ["*"] : values;
}

/**
 * Turns a blank field into an absent YAML value.
 *
 * @param value - Field text
 * @returns Trimmed text, or undefined when it is blank
 */
export function blankToUndefined(value: string): string | undefined {
  const normalized = value.trim();
  return normalized.length === 0 ? undefined : normalized;
}

/**
 * Qualifier values already stored on an event.
 *
 * @param event - Event whose qualifiers to read
 * @param filters - Event filters, when the document has them
 * @returns Qualifiers the form can edit
 */
export function readQualifiers(
  event: EditorEvent,
  filters: TriggerDocument["on"][string]["filters"],
): QualifierValues {
  const values: QualifierValues = {};
  for (const qualifier of eventDefinition(event).qualifiers) {
    const value = filters?.[qualifier.key];
    if (value !== undefined) values[qualifier.key] = value;
  }
  return values;
}

/**
 * Qualifier values the form is about to write for one event.
 *
 * @param value - Current form
 * @param event - Event being written
 * @returns Qualifiers that event owns
 */
/**
 * Sets one qualifier on one event. The primary event also updates `qualifiers`.
 *
 * @param value - Current form
 * @param event - Event whose qualifier changes
 * @param key - Qualifier to write
 * @param next - The new value
 * @returns The form with that qualifier stored
 */
export function setEventQualifier(
  value: TriggerFormValue,
  event: EditorEvent,
  key: QualifierKey,
  next: string,
): TriggerFormValue {
  const eventQualifiers = {
    ...value.eventQualifiers,
    [event]: { ...value.eventQualifiers?.[event], [key]: next },
  };
  if (event !== value.event) return { ...value, eventQualifiers };
  return { ...value, qualifiers: { ...value.qualifiers, [key]: next }, eventQualifiers };
}

function authoredQualifiers(value: TriggerFormValue, event: EditorEvent): QualifierValues {
  const source =
    event === value.event ? value.qualifiers : (value.eventQualifiers?.[event] ?? value.qualifiers);
  const filters: QualifierValues = {};
  for (const qualifier of eventDefinition(event).qualifiers) {
    const selection = source[qualifier.key];
    if (selection !== undefined) filters[qualifier.key] = selection.trim();
  }
  return filters;
}

/**
 * True when a YAML map has no entries left.
 *
 * @param value - Node from the document
 * @returns Whether the map is empty
 */
function isEmptyMap(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  if ("items" in value && Array.isArray(value.items)) return value.items.length === 0;
  return Object.keys(value).length === 0;
}
