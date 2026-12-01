/* oxlint-disable eslint-plugin-react-perf/jsx-no-new-function-as-prop -- each output row binds its own type, maximum, and required flag */
import { Plus, Trash2 } from "lucide-react";

import { CheckboxField } from "../components/app/checkbox-field.js";
import { FormField } from "../components/app/form-field.js";
import { Button } from "../components/ui/button.js";
import { message } from "../i18n/messages.js";
import type { OutputDraft } from "./configuration/form-drafts.js";

/**
 * Output grants on a run or one agent reaction.
 *
 * `max` is empty when the document sets no limit. Keys other than `max` and `required`
 * stay on the row and are written back only when the row changes.
 */
export function OutputFields({
  idPrefix,
  value,
  error,
  onChange,
}: {
  idPrefix: string;
  value: readonly OutputDraft[] | undefined;
  error?: string | undefined;
  onChange: (value: OutputDraft[]) => void;
}) {
  const rows = value ?? [];
  return (
    <div className="grid gap-4">
      <div className="grid gap-1">
        <p className="text-sm text-foreground">{message(undefined, "trigger.outputs.title")}</p>
        <p className="text-sm text-muted-foreground">
          {message(undefined, "trigger.outputs.description")}
        </p>
      </div>
      {rows.map((row, index) => (
        <div key={`${idPrefix}-${String(index)}`} className="flex items-start gap-2">
          <div className="grid min-w-0 flex-1 gap-4 sm:grid-cols-2">
            <FormField
              id={`${idPrefix}-type-${String(index)}`}
              label={message(undefined, "trigger.outputs.type")}
              kind="text"
              name={`${idPrefix}-type-${String(index)}`}
              value={row.type}
              onChange={(type) => onChange(updateRow(rows, index, { type }))}
              {...(error !== undefined && index === 0 ? { error } : {})}
            />
            <FormField
              id={`${idPrefix}-max-${String(index)}`}
              label={message(undefined, "trigger.outputs.max")}
              kind="text"
              name={`${idPrefix}-max-${String(index)}`}
              value={row.max}
              onChange={(max) => onChange(updateRow(rows, index, { max }))}
            />
            <CheckboxField
              id={`${idPrefix}-required-${String(index)}`}
              label={message(undefined, "trigger.outputs.required")}
              description={message(undefined, "trigger.outputs.requiredDescription")}
              checked={row.required}
              onChange={(required) => onChange(updateRow(rows, index, { required }))}
            />
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="shrink-0"
            aria-label={message(undefined, "trigger.outputs.remove")}
            onClick={() => onChange(rows.filter((_, item) => item !== index))}
          >
            <Trash2 aria-hidden="true" />
          </Button>
        </div>
      ))}
      <div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => onChange([...rows, { type: "", max: "", required: false, extra: "" }])}
        >
          <Plus aria-hidden="true" /> {message(undefined, "trigger.outputs.add")}
        </Button>
      </div>
    </div>
  );
}

function updateRow(
  rows: readonly OutputDraft[],
  index: number,
  patch: Partial<OutputDraft>,
): OutputDraft[] {
  return rows.map((row, item) => (item === index ? { ...row, ...patch } : row));
}
