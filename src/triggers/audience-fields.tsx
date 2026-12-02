/* oxlint-disable eslint-plugin-react-perf/jsx-no-new-function-as-prop -- each audience row binds that event */
import { FormField } from "../components/app/form-field.js";
import { SegmentedControl, type SegmentedOption } from "../components/app/segmented-control.js";
import { message } from "../i18n/messages.js";
import { eventDefinition, type EditorEvent } from "./configuration/events.js";
import type { TriggerFormValue } from "./configuration/editor.js";
import {
  eventAudience,
  selectedTriggerEvents,
  setEventAudience,
  setSharedAudience,
} from "./configuration/form-events.js";

const AUDIENCE_OPTIONS: readonly SegmentedOption[] = [
  { value: "everyone", label: message(undefined, "trigger.audience.everyone") },
  { value: "specific", label: message(undefined, "trigger.audience.specific") },
];

/**
 * Who may start the event this card is asking about.
 *
 * One control when every selected event listens to the same people, and one control per event
 * when they do not. A trigger with several events does not render this card: each event section
 * asks on its own, through `EventAudienceField`.
 */
export function AudienceFields({
  form,
  onChange,
}: {
  form: TriggerFormValue;
  onChange: (value: TriggerFormValue) => void;
}) {
  const events = selectedTriggerEvents(form).filter(
    (event) => eventDefinition(event).origin === "provider",
  );
  const [first] = events;
  if (first === undefined) return null;
  const firstAudience = eventAudience(form, first);
  const shared = events.every((event) => eventAudience(form, event) === firstAudience);
  if (shared) {
    return (
      <AudienceRow
        id="trigger"
        label={message(undefined, "trigger.audience.label")}
        audience={form.allowedUsers}
        onChange={(audience) => onChange(setSharedAudience(form, audience))}
      />
    );
  }
  return (
    <div className="grid gap-4">
      {events.map((event) => (
        <AudienceRow
          key={event}
          id={`trigger-${event}`}
          label={eventDefinition(event).label}
          audience={eventAudience(form, event)}
          onChange={(audience) => onChange(setEventAudience(form, event, audience))}
        />
      ))}
    </div>
  );
}

/**
 * Who may start one event, rendered inside that event's section.
 *
 * @param props - The event and the form that stores its audience
 */
export function EventAudienceField({
  event,
  form,
  onChange,
}: {
  event: EditorEvent;
  form: TriggerFormValue;
  onChange: (value: TriggerFormValue) => void;
}) {
  return (
    <AudienceRow
      id={`trigger-${event}`}
      label={message(undefined, "trigger.audience.label")}
      audience={eventAudience(form, event)}
      onChange={(audience) => onChange(setEventAudience(form, event, audience))}
    />
  );
}

function AudienceRow({
  id,
  label,
  audience,
  onChange,
}: {
  id: string;
  label: string;
  audience: string;
  onChange: (audience: string) => void;
}) {
  const everyone = audience.trim() === "*";
  const error =
    audience.trim().length === 0 ? message(undefined, "trigger.audience.empty") : undefined;
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <FormField id={`${id}-audience`} label={label}>
        {() => (
          <SegmentedControl
            label={label}
            value={everyone ? "everyone" : "specific"}
            options={AUDIENCE_OPTIONS}
            onChange={(choice) => onChange(audienceAfterChoice(audience, choice))}
          />
        )}
      </FormField>
      {everyone ? null : (
        <FormField
          id={`${id}-users`}
          label={message(undefined, "trigger.audience.users")}
          description={message(undefined, "trigger.audience.usersDescription")}
          kind="text"
          name="allowedUsers"
          value={audience}
          onChange={onChange}
          required
          {...(error === undefined ? {} : { error })}
        />
      )}
    </div>
  );
}

/**
 * Everyone clears the list. Choosing specific people starts blank when the event currently
 * listens to everyone, so the field does not keep a literal star.
 *
 * @param audience - Current audience
 * @param choice - Segment the reader picked
 * @returns The audience to store
 */
function audienceAfterChoice(audience: string, choice: string): string {
  if (choice === "everyone") return "*";
  if (audience.trim() === "*") return "";
  return audience;
}
