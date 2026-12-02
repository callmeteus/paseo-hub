/* oxlint-disable eslint-plugin-react-perf/jsx-no-new-function-as-prop -- the locale choice writes one field */
import { Combobox } from "../components/app/combobox.js";
import { FormField } from "../components/app/form-field.js";
import { message } from "../i18n/messages.js";

const LOCALE_OPTIONS = [
  { value: "", label: message(undefined, "trigger.locale.default") },
  { value: "en", label: message(undefined, "trigger.locale.en") },
  { value: "pt-BR", label: message(undefined, "trigger.locale.pt") },
];

/**
 * `run.locale`. Empty leaves the key off the document, and system messages stay in English.
 */
export function LocaleField({
  value,
  error,
  onChange,
}: {
  value: string | undefined;
  error?: string | undefined;
  onChange: (value: string) => void;
}) {
  return (
    <FormField
      id="trigger-locale"
      label={message(undefined, "trigger.locale.label")}
      description={message(undefined, "trigger.locale.description")}
      {...(error === undefined ? {} : { error })}
    >
      {(control) => (
        <Combobox
          {...control}
          value={value ?? ""}
          options={LOCALE_OPTIONS}
          placeholder={message(undefined, "trigger.locale.default")}
          empty={message(undefined, "trigger.locale.default")}
          onChange={(option) => onChange(option.value)}
        />
      )}
    </FormField>
  );
}
