/** The YAML filter keys the form knows how to qualify. */
export type QualifierKey = "label";

/** Draft values for the qualifiers declared by the selected event. */
export type QualifierValues = Partial<Record<QualifierKey, string>>;

export interface QualifierDefinition {
  key: QualifierKey;
  kind: "string";
  label: string;
  description: string;
  required: boolean;
}

interface EventDefinition {
  provider:
    | "github"
    | "slack"
    | "discord"
    | "linear"
    | "telegram"
    | "manual"
    | "schedule"
    | "webhook";
  label: string;
  origin: "hub" | "provider";
  /** A provider event can require a connection, allow it to be omitted, or reject one. */
  connection: "required" | "optional" | "none";
  qualifiers: readonly QualifierDefinition[];
}

const ADDED_LABEL: QualifierDefinition = {
  key: "label",
  kind: "string",
  label: "Added label",
  description:
    "Match the label added by this event, not labels already on the issue or pull request.",
  required: true,
};

function event(
  provider: EventDefinition["provider"],
  label: string,
  qualifiers: readonly QualifierDefinition[] = [],
): EventDefinition {
  const origin =
    provider === "manual" || provider === "schedule" || provider === "webhook" ? "hub" : "provider";
  return {
    provider,
    label,
    qualifiers,
    origin,
    connection: connectionFor(provider, origin),
  };
}

function connectionFor(
  provider: EventDefinition["provider"],
  origin: EventDefinition["origin"],
): EventDefinition["connection"] {
  if (origin === "hub") return "none";
  if (provider === "telegram") return "optional";
  return "required";
}

const EVENTS = {
  "slack.mention": event("slack", "Slack mention"),
  "slack.message": event("slack", "New message in channel"),
  "slack.reaction": event("slack", "Reaction on a Slack message"),
  "telegram.mention": event("telegram", "Telegram mention"),
  "telegram.message": event("telegram", "Telegram message"),
  "discord.mention": event("discord", "Discord mention"),
  "github.issue_created": event("github", "GitHub issue created"),
  "github.pull_request_created": event("github", "GitHub pull request created"),
  "github.pull_request_ready_for_review": event("github", "GitHub pull request ready for review"),
  "github.pull_request_synchronized": event(
    "github",
    "GitHub pull request updated with new commits",
  ),
  "github.issue_comment_created": event("github", "GitHub issue comment created"),
  "github.pull_request_comment_created": event("github", "GitHub pull request comment created"),
  "github.issue_label_added": event("github", "GitHub issue label added", [ADDED_LABEL]),
  "github.pull_request_label_added": event("github", "GitHub pull request label added", [
    ADDED_LABEL,
  ]),
  "github.issue_comment": event("github", "GitHub issue or PR comment webhook"),
  "github.issues": event("github", "GitHub issue webhook"),
  "github.pull_request": event("github", "GitHub pull request webhook"),
  "github.pull_request_review": event("github", "GitHub pull request review webhook"),
  "github.pull_request_review_comment": event("github", "GitHub review comment webhook"),
  "github.push": event("github", "GitHub push"),
  "linear.issue_entered_scope": event("linear", "Linear issue entered scope"),
  "linear.issue_assigned": event("linear", "Linear issue assigned"),
  "linear.comment_created": event("linear", "Linear comment created"),
  "schedule.tick": event("schedule", "Schedule"),
  "manual.run": event("manual", "Manual run"),
  "webhook.received": event("webhook", "Webhook"),
};

export type EditorEvent = keyof typeof EVENTS;
export const EDITOR_EVENTS = Object.keys(EVENTS).filter(isEditorEvent);

export function isEditorEvent(value: string): value is EditorEvent {
  return Object.hasOwn(EVENTS, value);
}

export function parseEditorEvent(value: string): EditorEvent {
  return isEditorEvent(value) ? value : "manual.run";
}

export function eventDefinition(eventId: EditorEvent): EventDefinition {
  return EVENTS[eventId];
}

/**
 * Slack and Telegram events match message text. The form edits that pattern per event.
 * A Slack reaction has no text; its emoji filters stay in YAML.
 *
 * @param event - Event the form is editing
 * @returns Whether the event has a message pattern
 */
export function eventEditsMessage(name: EditorEvent): boolean {
  if (name === "slack.reaction") return false;
  const provider = eventDefinition(name).provider;
  return provider === "slack" || provider === "telegram";
}
