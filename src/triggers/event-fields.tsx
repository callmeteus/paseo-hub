/* oxlint-disable eslint-plugin-react-perf/jsx-no-new-function-as-prop -- event controls bind their own configuration */
import { CheckboxField } from "../components/app/checkbox-field.js";
import { FormField } from "../components/app/form-field.js";
import { CopyButton } from "../components/app/copy-field.js";
import { SegmentedControl } from "../components/app/segmented-control.js";
import { message } from "../i18n/messages.js";
import { eventDefinition, eventEditsMessage } from "./configuration/events.js";
import { type TriggerFieldErrors, type TriggerFormValue } from "./configuration/editor.js";
import {
  eventBots,
  eventChannelText,
  eventDirect,
  eventGroupText,
  selectedTriggerEvents,
  setEventBots,
  setEventChannels,
  setEventDirect,
  setEventGroups,
  setEventPatternMode,
  setEventQualifier,
  setEventRegex,
} from "./configuration/form-events.js";
import { ScheduleFields } from "./schedule/fields.js";
import { SlackChannelPicker } from "./slack/channel-picker.js";

const PATTERN_MODES = [
  { value: "all", label: message(undefined, "trigger.pattern.modeAll") },
  { value: "any", label: message(undefined, "trigger.pattern.modeAny") },
];

/** Source-specific controls live behind the event form boundary. */
export function EventFields({
  value,
  errors,
  organizationSlug,
  onChange,
}: {
  value: TriggerFormValue;
  errors: TriggerFieldErrors;
  organizationSlug: string;
  onChange: (value: TriggerFormValue) => void;
}) {
  const events = selectedTriggerEvents(value);
  const slack = events.some((event) => eventDefinition(event).provider === "slack");
  const telegram = events.some((event) => eventDefinition(event).provider === "telegram");
  return (
    <>
      <ScheduleFields
        event={value.event}
        value={value.recurrence}
        error={errors.recurrence}
        onChange={(recurrence) => onChange({ ...value, recurrence })}
      />
      {slack ? (
        <ChannelFields value={value} organizationSlug={organizationSlug} onChange={onChange} />
      ) : null}
      {telegram ? <GroupFields value={value} onChange={onChange} /> : null}
      <MessageAudienceFields value={value} onChange={onChange} />
      <MessageTextFields value={value} error={errors.regex} onChange={onChange} />
      {value.event === "webhook.received" ? <WebhookFields value={value} errors={errors} /> : null}
      {eventDefinition(value.event).provider === "slack" ? (
        <p className="text-sm text-muted-foreground">Send to Slack is on.</p>
      ) : null}
      <QualifierFields value={value} errors={errors} onChange={onChange} />
    </>
  );
}

/**
 * One channel list per Slack event. A single event keeps the original field.
 */
function ChannelFields({
  value,
  organizationSlug,
  onChange,
}: {
  value: TriggerFormValue;
  organizationSlug: string;
  onChange: (value: TriggerFormValue) => void;
}) {
  const events = selectedTriggerEvents(value).filter(
    (event) => eventDefinition(event).provider === "slack",
  );
  return (
    <div className="grid gap-4">
      {events.map((event) => (
        <div key={event} className="grid gap-4">
          {events.length > 1 ? (
            <p className="text-sm text-muted-foreground">{eventDefinition(event).label}</p>
          ) : null}
          <FormField
            id={`trigger-channels-${event}`}
            label="Channels"
            description="Leave empty to include every channel."
          >
            {(control) => (
              <SlackChannelPicker
                control={control}
                organizationSlug={organizationSlug}
                connection={value.connection}
                value={eventChannelText(value, event)}
                onChange={(channels) => onChange(setEventChannels(value, event, channels))}
              />
            )}
          </FormField>
        </div>
      ))}
    </div>
  );
}

/**
 * Bot messages and direct messages, one pair per Slack or Telegram event.
 */
function MessageAudienceFields({
  value,
  onChange,
}: {
  value: TriggerFormValue;
  onChange: (value: TriggerFormValue) => void;
}) {
  const events = selectedTriggerEvents(value).filter((event) => eventEditsMessage(event));
  if (events.length === 0) return null;
  return (
    <div className="grid gap-4">
      {events.map((event) => (
        <div key={event} className="grid gap-4">
          {events.length > 1 ? (
            <p className="text-sm text-muted-foreground">{eventDefinition(event).label}</p>
          ) : null}
          <CheckboxField
            id={`trigger-include-bots-${event}`}
            label="Include bot messages"
            description="Run when another app posts."
            checked={eventBots(value, event)}
            onChange={(includeBots) => onChange(setEventBots(value, event, includeBots))}
          />
          {eventDefinition(event).provider === "slack" ? (
            <CheckboxField
              id={`trigger-direct-messages-${event}`}
              label="Direct messages"
              description="Also run for a one-to-one direct message."
              checked={eventDirect(value, event)}
              onChange={(directMessages) => onChange(setEventDirect(value, event, directMessages))}
            />
          ) : null}
        </div>
      ))}
    </div>
  );
}

/**
 * Telegram group ids, one list per event. Empty listens to every group.
 */
function GroupFields({
  value,
  onChange,
}: {
  value: TriggerFormValue;
  onChange: (value: TriggerFormValue) => void;
}) {
  const events = selectedTriggerEvents(value).filter(
    (event) => eventDefinition(event).provider === "telegram",
  );
  return (
    <div className="grid gap-4">
      {events.map((event) => (
        <FormField
          key={event}
          id={`trigger-groups-${event}`}
          label={
            events.length > 1
              ? `${eventDefinition(event).label} ${message(undefined, "trigger.groups.label")}`
              : message(undefined, "trigger.groups.label")
          }
          description={message(undefined, "trigger.groups.description")}
          kind="text"
          name={`groups-${event}`}
          value={eventGroupText(value, event)}
          onChange={(groups) => onChange(setEventGroups(value, event, groups))}
        />
      ))}
    </div>
  );
}

/**
 * Message text each Slack or Telegram event matches. A locked pattern stays on the document.
 */
function MessageTextFields({
  value,
  error,
  onChange,
}: {
  value: TriggerFormValue;
  error: string | undefined;
  onChange: (value: TriggerFormValue) => void;
}) {
  const events = selectedTriggerEvents(value).filter((event) => eventEditsMessage(event));
  if (events.length === 0) return null;
  return (
    <div className="grid gap-4">
      {events.map((event) => {
        const locked = value.patternLocked?.[event] === true;
        const mode = value.patternMode?.[event] ?? "all";
        return (
          <div key={event} className="grid gap-4">
            {events.length > 1 ? (
              <p className="text-sm text-muted-foreground">{eventDefinition(event).label}</p>
            ) : null}
            {locked ? (
              <p className="text-sm text-muted-foreground">
                {message(undefined, "trigger.pattern.locked")}
              </p>
            ) : (
              <>
                <SegmentedControl
                  label={message(undefined, "trigger.pattern.label")}
                  value={mode}
                  options={PATTERN_MODES}
                  onChange={(next) =>
                    onChange(setEventPatternMode(value, event, next === "any" ? "any" : "all"))
                  }
                />
                <FormField
                  id={`trigger-regex-${event}`}
                  label={message(undefined, "trigger.pattern.label")}
                  description={message(
                    undefined,
                    mode === "any"
                      ? "trigger.pattern.descriptionAny"
                      : "trigger.pattern.descriptionAll",
                  )}
                  kind="multiline"
                  name={`regex-${event}`}
                  value={value.regex?.[event] ?? ""}
                  onChange={(expressions) => onChange(setEventRegex(value, event, expressions))}
                  {...(error === undefined ? {} : { error })}
                />
              </>
            )}
          </div>
        );
      })}
    </div>
  );
}

/**
 * Qualifiers each selected event owns. The primary event also stores them on `qualifiers`.
 */
function QualifierFields({
  value,
  errors,
  onChange,
}: {
  value: TriggerFormValue;
  errors: TriggerFieldErrors;
  onChange: (value: TriggerFormValue) => void;
}) {
  const events = selectedTriggerEvents(value).filter(
    (event) => eventDefinition(event).qualifiers.length > 0,
  );
  return (
    <>
      {events.map((event) =>
        eventDefinition(event).qualifiers.map((qualifier) => {
          const error = errors[`qualifiers.${qualifier.key}`];
          const current =
            event === value.event
              ? value.qualifiers[qualifier.key]
              : value.eventQualifiers?.[event]?.[qualifier.key];
          return (
            <FormField
              key={`${event}-${qualifier.key}`}
              id={
                events.length === 1
                  ? `trigger-qualifier-${qualifier.key}`
                  : `trigger-qualifier-${event}-${qualifier.key}`
              }
              name={qualifier.key}
              label={
                events.length === 1
                  ? qualifier.label
                  : `${eventDefinition(event).label} ${qualifier.label}`
              }
              description={qualifier.description}
              kind="text"
              value={current ?? ""}
              onChange={(next) => onChange(setEventQualifier(value, event, qualifier.key, next))}
              required={qualifier.required}
              {...(error === undefined ? {} : { error })}
            />
          );
        }),
      )}
    </>
  );
}

function WebhookFields({ value, errors }: { value: TriggerFormValue; errors: TriggerFieldErrors }) {
  const url = webhookUrl(value.webhookSecret);
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <FormField
        id="trigger-webhook-url"
        name="webhookUrl"
        label="URL"
        description="Send a POST request to this address."
        kind="text"
        value={url}
        onChange={() => undefined}
        disabled
        {...(errors.webhookSecret === undefined ? {} : { error: errors.webhookSecret })}
      />
      <div className="flex items-end">
        <CopyButton label="Webhook URL" value={url} />
      </div>
    </div>
  );
}

function webhookUrl(secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.length === 0) return "";
  const origin = typeof window === "undefined" ? "" : window.location.origin;
  return `${origin}/api/automations/hooks/${trimmed}`;
}
