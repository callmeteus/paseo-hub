/* oxlint-disable eslint-plugin-react-perf/jsx-no-new-function-as-prop, eslint-plugin-react-perf/jsx-no-jsx-as-prop -- event controls bind their own configuration, and the section mark is that event's glyph */
import { useState } from "react";

import { CheckboxField } from "../components/app/checkbox-field.js";
import { Disclosure } from "../components/app/disclosure.js";
import { FormField } from "../components/app/form-field.js";
import { CopyButton } from "../components/app/copy-field.js";
import { SegmentedControl } from "../components/app/segmented-control.js";
import { ProviderGlyph } from "../connections/provider-glyph.js";
import { message } from "../i18n/messages.js";
import { EventAudienceField } from "./audience-fields.js";
import { eventDefinition, eventEditsMessage, type EditorEvent } from "./configuration/events.js";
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
  if (events.length > 1) {
    return (
      <GroupedEventFields
        events={events}
        value={value}
        errors={errors}
        organizationSlug={organizationSlug}
        onChange={onChange}
      />
    );
  }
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

/**
 * One section per selected event. A single event stays on the card itself, with no extra section.
 */
function GroupedEventFields({
  events,
  value,
  errors,
  organizationSlug,
  onChange,
}: {
  events: readonly EditorEvent[];
  value: TriggerFormValue;
  errors: TriggerFieldErrors;
  organizationSlug: string;
  onChange: (value: TriggerFormValue) => void;
}) {
  return (
    <>
      {events.map((event) => (
        <EventSection
          key={event}
          event={event}
          value={value}
          errors={errors}
          organizationSlug={organizationSlug}
          onChange={onChange}
        />
      ))}
      {eventDefinition(value.event).provider === "slack" ? (
        <p className="text-sm text-muted-foreground">Send to Slack is on.</p>
      ) : null}
    </>
  );
}

/**
 * The filters of one event, under that event's name and mark. Open, so the boundary is visible
 * while the fields stay where they are typed.
 */
function EventSection({
  event,
  value,
  errors,
  organizationSlug,
  onChange,
}: {
  event: EditorEvent;
  value: TriggerFormValue;
  errors: TriggerFieldErrors;
  organizationSlug: string;
  onChange: (value: TriggerFormValue) => void;
}) {
  const [open, setOpen] = useState(true);
  const definition = eventDefinition(event);
  return (
    <Disclosure
      id={`trigger-event-${event}`}
      open={open}
      onOpenChange={setOpen}
      media={<ProviderGlyph provider={definition.provider} />}
      title={definition.label}
    >
      <div className="grid gap-4">
        <EventPlaceField
          event={event}
          value={value}
          organizationSlug={organizationSlug}
          onChange={onChange}
        />
        <EventMessageFlags event={event} value={value} onChange={onChange} />
        <EventPatternField event={event} value={value} error={errors.regex} onChange={onChange} />
        <EventQualifierList event={event} value={value} errors={errors} onChange={onChange} />
        {definition.origin === "provider" ? (
          <EventAudienceField event={event} form={value} onChange={onChange} />
        ) : null}
      </div>
    </Disclosure>
  );
}

/** Channels for Slack, groups for Telegram. Other providers have neither. */
function EventPlaceField({
  event,
  value,
  organizationSlug,
  onChange,
}: {
  event: EditorEvent;
  value: TriggerFormValue;
  organizationSlug: string;
  onChange: (value: TriggerFormValue) => void;
}) {
  const provider = eventDefinition(event).provider;
  if (provider === "slack") {
    return (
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
    );
  }
  if (provider === "telegram") {
    return (
      <FormField
        id={`trigger-groups-${event}`}
        label={message(undefined, "trigger.groups.label")}
        description={message(undefined, "trigger.groups.description")}
        kind="text"
        name={`groups-${event}`}
        value={eventGroupText(value, event)}
        onChange={(groups) => onChange(setEventGroups(value, event, groups))}
      />
    );
  }
  return null;
}

/** Bot messages, and a Slack direct message. The section heading already names the event. */
function EventMessageFlags({
  event,
  value,
  onChange,
}: {
  event: EditorEvent;
  value: TriggerFormValue;
  onChange: (value: TriggerFormValue) => void;
}) {
  if (!eventEditsMessage(event)) return null;
  return (
    <>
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
    </>
  );
}

/** Every line or any line, then the pattern. A locked pattern stays a note. */
function EventPatternField({
  event,
  value,
  error,
  onChange,
}: {
  event: EditorEvent;
  value: TriggerFormValue;
  error: string | undefined;
  onChange: (value: TriggerFormValue) => void;
}) {
  if (!eventEditsMessage(event)) return null;
  if (value.patternLocked?.[event] === true) {
    return (
      <p className="text-sm text-muted-foreground">
        {message(undefined, "trigger.pattern.locked")}
      </p>
    );
  }
  const mode = value.patternMode?.[event] ?? "all";
  return (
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
          mode === "any" ? "trigger.pattern.descriptionAny" : "trigger.pattern.descriptionAll",
        )}
        kind="multiline"
        name={`regex-${event}`}
        value={value.regex?.[event] ?? ""}
        onChange={(expressions) => onChange(setEventRegex(value, event, expressions))}
        {...(error === undefined ? {} : { error })}
      />
    </>
  );
}

/** Qualifiers the event declares. The section heading already names the event. */
function EventQualifierList({
  event,
  value,
  errors,
  onChange,
}: {
  event: EditorEvent;
  value: TriggerFormValue;
  errors: TriggerFieldErrors;
  onChange: (value: TriggerFormValue) => void;
}) {
  const qualifiers = eventDefinition(event).qualifiers;
  if (qualifiers.length === 0) return null;
  return (
    <>
      {qualifiers.map((qualifier) => {
        const error = errors[`qualifiers.${qualifier.key}`];
        const current =
          event === value.event
            ? value.qualifiers[qualifier.key]
            : value.eventQualifiers?.[event]?.[qualifier.key];
        return (
          <FormField
            key={qualifier.key}
            id={`trigger-qualifier-${event}-${qualifier.key}`}
            name={qualifier.key}
            label={qualifier.label}
            description={qualifier.description}
            kind="text"
            value={current ?? ""}
            onChange={(next) => onChange(setEventQualifier(value, event, qualifier.key, next))}
            required={qualifier.required}
            {...(error === undefined ? {} : { error })}
          />
        );
      })}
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
