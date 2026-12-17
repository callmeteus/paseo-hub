/* oxlint-disable eslint-plugin-react-perf/jsx-no-new-function-as-prop, eslint-plugin-react-perf/jsx-no-new-object-as-prop, eslint-plugin-react-perf/jsx-no-new-array-as-prop, eslint-plugin-react-perf/jsx-no-jsx-as-prop -- focused trigger screens bind one document, and a row's link, timestamp, and action are that row's own slots */
/* oxlint-disable typescript-eslint/no-unsafe-type-assertion -- generated routes cannot express server-resolved organization URLs */
import { useSnapshotQuery } from "../queries/index.js";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { ArrowLeft, Braces, FileText, LockKeyhole, Plus } from "lucide-react";
import { useMemo, useState, type FormEvent, type ReactNode } from "react";

import { Card } from "../components/app/card.js";
import { ConfirmAction, ConfirmMenuItem } from "../components/app/confirm-action.js";
import { RowActions } from "../components/app/row-actions.js";
import { Combobox, type ComboboxOption } from "../components/app/combobox.js";
import { CheckboxField } from "../components/app/checkbox-field.js";
import { CopyButton } from "../components/app/copy-field.js";
import { DataCell, DataRow, DataTable, DataTableSkeleton } from "../components/app/data-table.js";
import { Disclosure } from "../components/app/disclosure.js";
import { FailureAlert, WarningAlert } from "../components/app/failure-alert.js";
import { FormActions } from "../components/app/form-actions.js";
import { FieldSkeleton, FormField } from "../components/app/form-field.js";
import { LoadingLine, Spinner } from "../components/app/loading.js";
import { PageHeader, PageHeaderSkeleton } from "../components/app/page.js";
import { RelativeTime } from "../components/app/relative-time.js";
import { Steps } from "../components/app/steps.js";
import { SegmentedControl, type SegmentedOption } from "../components/app/segmented-control.js";
import { StatusPill, statusLabel } from "../components/app/status-pill.js";
import { TwoLine } from "../components/app/two-line.js";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";
import { message } from "../i18n/messages.js";
import { GuardrailFields } from "./guardrail-fields.js";
import { LocaleField } from "./locale-field.js";
import { OutputFields } from "./output-fields.js";
import { InstructionsEditor } from "./instructions-editor.js";
import { WorktreeFields } from "./worktree-fields.js";
import { ANY_DAEMON, daemonAffinityLabel, isAnyDaemonTarget } from "./configuration/any-daemon.js";
import { emptyWorktree, textInstructions } from "./configuration/form-drafts.js";
import { SiteHeaderActions } from "../shell/site-header-actions.js";
import { ProviderGlyph } from "../connections/provider-glyph.js";
import { CodeEditor } from "../projects/configuration/code-editor.js";
import { useRouteTenant } from "../projects/context.js";
import type { Result } from "../contract/respond.js";
import {
  describeTriggerEvent,
  applyAutomationTemplate,
  changeTriggerEvent,
  mergeTriggerForm,
  projectTriggerForm,
  triggerFormErrors,
  type TriggerFieldErrors,
  type TriggerFormValue,
} from "./configuration/editor.js";
import { selectedTriggerEvents, toggleTriggerEvent } from "./configuration/form-events.js";
import { blankSlackAgentDraft, eventsAllowSlackAgent } from "./slack/agent-block.js";
import { SlackAgentFields } from "./slack-agent-fields.js";
import { deleteTrigger, saveTrigger, triggerSnapshot, type TriggerSnapshot } from "./functions.js";
import { daemonProviderSnapshot } from "../daemons/functions.js";
import type { HubProviderSnapshotEntry } from "../hub/protocol.js";
import { AudienceFields } from "./audience-fields.js";
import { EventFields } from "./event-fields.js";
import { AutomationTemplates, automationTemplateFromLocation } from "./templates.js";
import { EDITOR_EVENTS, eventDefinition, parseEditorEvent } from "./configuration/events.js";
import { ReactionFlow } from "./configuration/reaction-form.js";
import { AddReaction, ReactionFlowEditor } from "./reaction-flow.js";
import { selectedProviderModel } from "./provider-catalog.js";
import { supportsUnattendedRuns } from "./configuration/unattended.js";

type BrowserTrigger = TriggerSnapshot["triggers"][number];
type EditorMode = "form" | "yaml";

/** Every form value the operator types into a control, i.e. everything but the event and the switch. */
type TriggerTextField = Exclude<
  {
    [Key in keyof TriggerFormValue]-?: TriggerFormValue[Key] extends string ? Key : never;
  }[keyof TriggerFormValue],
  "event"
>;

const TRIGGER_COLUMNS = [
  { header: "Automation", fill: true },
  { header: "Event", fill: true, className: "hidden md:table-cell" },
  { header: "Daemon", fill: true },
  { header: "Last triggered", className: "hidden xl:table-cell" },
  { header: "Status" },
  { header: "", align: "end" },
] as const;

const EVENT_OPTIONS: readonly ComboboxOption[] = EDITOR_EVENTS.map((value) => {
  const { label, provider } = eventDefinition(value);
  return {
    value,
    label,
    detail: value,
    keywords: [label, value],
    icon: <ProviderGlyph provider={provider} />,
  };
});

const TRIGGERS_DESCRIPTION = "Run an agent when something happens.";
const TRIGGER_EDITOR_DESCRIPTION = "Choose what starts the agent and what it should do.";

export function TriggersPanel() {
  const tenant = useRouteTenant();
  const scope = { organizationSlug: tenant.organization.slug };
  const snapshot = useTriggerSnapshot(scope.organizationSlug);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const removeCommand = useServerFn(deleteTrigger) as (input: {
    data: { organizationSlug: string; triggerId: string };
  }) => Promise<Result<{ state: "complete" }>>;
  const remove = useMutation({
    mutationFn: removeCommand,
    onSuccess: async (result) => {
      if (result.status !== "ok") return;
      await queryClient.invalidateQueries({ queryKey: ["triggers", scope.organizationSlug] });
    },
  });
  const [search, setSearch] = useState("");
  if (snapshot.status === "pending") {
    return (
      <>
        <PageHeader title="Automations" description={TRIGGERS_DESCRIPTION} />
        <DataTableSkeleton label="Automations" columns={TRIGGER_COLUMNS} />
      </>
    );
  }
  if (snapshot.status === "error") {
    return <TriggerLoadError error={snapshot.error} />;
  }
  const data = snapshot.data;
  const query = search.trim().toLowerCase();
  const visibleTriggers = data.triggers.filter((trigger) =>
    query.length === 0 ? true : trigger.name.toLowerCase().includes(query),
  );
  const triggerPath = (triggerId: string) =>
    `/o/${scope.organizationSlug}/triggers/${triggerId}` as never;
  return (
    <>
      <PageHeader title="Automations" description={TRIGGERS_DESCRIPTION}>
        {data.canManage ? (
          <Button asChild>
            <Link to={triggerPath("new")}>
              <Plus aria-hidden="true" /> New automation
            </Link>
          </Button>
        ) : null}
      </PageHeader>
      <div className="grid gap-6">
        {data.canManage ? <AutomationTemplates to={triggerPath("new")} /> : null}
        <Input
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Search automations"
          aria-label="Search automations"
        />
        <div className="grid gap-6">
          {data.daemons.length === 0 ? (
            <WarningAlert
              title="Add a daemon first"
              action={
                <Button asChild variant="outline" size="sm">
                  <Link to={`/o/${scope.organizationSlug}/daemons` as never}>Go to Daemons</Link>
                </Button>
              }
            >
              <p>Automations need a daemon that can run agents.</p>
            </WarningAlert>
          ) : null}
          {remove.data?.status === "error" ? (
            <FailureAlert
              standalone
              title="Automation not deleted"
              error={remove.data.error.message}
              fallback="Hub couldn't delete this automation."
            />
          ) : null}
          <DataTable
            label="Automations"
            columns={TRIGGER_COLUMNS}
            isEmpty={visibleTriggers.length === 0}
            empty={{
              title: search.trim().length === 0 ? "No automations" : "No matching automations",
              description:
                search.trim().length === 0
                  ? "Create one, or start from a template."
                  : "Try a different name.",
            }}
          >
            {visibleTriggers.map((trigger) => (
              <DataRow
                key={trigger.id}
                onSelect={() => {
                  void navigate({ to: triggerPath(trigger.id) });
                }}
              >
                <DataCell>
                  <span className="flex items-center gap-3">
                    <span
                      className="flex size-8 shrink-0 items-center justify-center rounded-md border bg-muted text-foreground"
                      role="img"
                      aria-label={`${trigger.provider} provider`}
                    >
                      <ProviderGlyph provider={trigger.provider} />
                    </span>
                    <TwoLine
                      primary={
                        <Link
                          to={triggerPath(trigger.id)}
                          title={trigger.name}
                          className="hover:underline"
                          onClick={(event) => event.stopPropagation()}
                        >
                          {trigger.name}
                        </Link>
                      }
                      secondary={
                        trigger.format === "legacy_multistep"
                          ? "Legacy YAML"
                          : (trigger.draft?.agent ?? "Advanced YAML")
                      }
                    />
                  </span>
                </DataCell>
                <DataCell>
                  <TriggerEvent trigger={trigger} />
                </DataCell>
                <DataCell>
                  {trigger.draft === null ? (
                    <span className="text-muted-foreground">Advanced configuration</span>
                  ) : (
                    <TwoLine
                      path
                      primary={daemonAffinityLabel(trigger.draft.daemon)}
                      secondary={trigger.draft.cwd}
                    />
                  )}
                </DataCell>
                <DataCell>
                  {trigger.lastTriggered === null ? (
                    <span className="text-muted-foreground">Never</span>
                  ) : (
                    <TwoLine
                      primary={<RelativeTime value={trigger.lastTriggered.receivedAt} />}
                      secondary={statusLabel(trigger.lastTriggered.status)}
                    />
                  )}
                </DataCell>
                <DataCell>
                  <StatusPill tone={trigger.enabled ? "success" : "neutral"}>
                    {trigger.enabled ? "Active" : "Inactive"}
                  </StatusPill>
                </DataCell>
                <DataCell>
                  {data.canManage ? (
                    <RowActions label={`Actions for ${trigger.name}`}>
                      <ConfirmMenuItem
                        busy={remove.isPending}
                        destructive
                        label="Delete"
                        title={`Delete ${trigger.name}?`}
                        description="This automation stops. Past runs stay in the activity list."
                        cancelLabel="Cancel"
                        confirmLabel="Delete automation"
                        onConfirm={() =>
                          remove.mutate({
                            data: {
                              organizationSlug: scope.organizationSlug,
                              triggerId: trigger.id,
                            },
                          })
                        }
                      />
                    </RowActions>
                  ) : null}
                </DataCell>
              </DataRow>
            ))}
          </DataTable>
        </div>
      </div>
    </>
  );
}

function TriggerEvent({ trigger }: { trigger: BrowserTrigger }) {
  const { kind, detail } = describeTriggerEvent(trigger.draft, trigger.event);
  return <TwoLine primary={kind} {...(detail === undefined ? {} : { secondary: detail })} />;
}

export function TriggerEditorPanel({ triggerId }: { triggerId: string }) {
  const tenant = useRouteTenant();
  const organizationSlug = tenant.organization.slug;
  const snapshot = useTriggerSnapshot(organizationSlug);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const saveCommand = useServerFn(saveTrigger) as (input: {
    data: { organizationSlug: string; triggerId?: string; yaml: string };
  }) => Promise<Result<{ state: "complete" }>>;
  const save = useMutation({
    mutationFn: saveCommand,
    onSuccess: async (result) => {
      if (result.status !== "ok") return;
      await queryClient.invalidateQueries({ queryKey: ["triggers", organizationSlug] });
      await navigate({ to: `/o/${organizationSlug}/triggers` as never });
    },
  });
  const removeCommand = useServerFn(deleteTrigger) as (input: {
    data: { organizationSlug: string; triggerId: string };
  }) => Promise<Result<{ state: "complete" }>>;
  const remove = useMutation({
    mutationFn: removeCommand,
    onSuccess: async (result) => {
      if (result.status !== "ok") return;
      await queryClient.invalidateQueries({ queryKey: ["triggers", organizationSlug] });
      await navigate({ to: `/o/${organizationSlug}/triggers` as never });
    },
  });
  if (snapshot.status === "pending") return <TriggerEditorSkeleton />;
  if (snapshot.status === "error") {
    return <TriggerLoadError error={snapshot.error} />;
  }
  const data = snapshot.data;
  const trigger = triggerId === "new" ? null : data.triggers.find(({ id }) => id === triggerId);
  if (trigger === undefined) {
    return (
      <FailureAlert
        title="Trigger not found"
        error={null}
        fallback="This trigger no longer exists. Return to the trigger list and choose another one."
      />
    );
  }
  const returnToList = () => {
    void navigate({ to: `/o/${organizationSlug}/triggers` as never });
  };
  return (
    <TriggerEditor
      key={trigger?.id ?? "new"}
      trigger={trigger}
      snapshot={data}
      saving={save.isPending}
      saveError={save.data?.status === "error" ? save.data.error.message : undefined}
      deleting={remove.isPending}
      deleteError={remove.data?.status === "error" ? remove.data.error.message : undefined}
      onDelete={
        trigger === null || trigger === undefined
          ? undefined
          : () =>
              remove.mutate({
                data: { organizationSlug, triggerId: trigger.id },
              })
      }
      onCancel={returnToList}
      onSave={(yaml) =>
        save.mutate({
          data: {
            organizationSlug,
            ...(trigger?.id === undefined ? {} : { triggerId: trigger.id }),
            yaml,
          },
        })
      }
    />
  );
}

function useTriggerSnapshot(organizationSlug: string) {
  const load = useServerFn(triggerSnapshot);
  return useSnapshotQuery({
    queryKey: ["triggers", organizationSlug],
    queryFn: () => load({ data: { organizationSlug } }),
  });
}

function TriggerLoadError({ error }: { error: string | null }) {
  return (
    <FailureAlert
      title="Automations unavailable"
      error={error}
      fallback="Hub couldn't load this organization's triggers."
    />
  );
}

function TriggerEditor({
  trigger,
  snapshot,
  saving,
  saveError,
  deleting,
  deleteError,
  onDelete,
  onCancel,
  onSave,
}: {
  trigger: BrowserTrigger | null;
  snapshot: TriggerSnapshot;
  saving: boolean;
  saveError: string | undefined;
  deleting: boolean;
  deleteError: string | undefined;
  onDelete: (() => void) | undefined;
  onCancel: () => void;
  onSave: (yaml: string) => void;
}) {
  const legacy = trigger?.format === "legacy_multistep";
  const editor = useTriggerEditorState(trigger, snapshot, legacy, onSave);
  const title = trigger === null ? "New automation" : trigger.name;
  const submitLabel = triggerSubmitLabel(editor.mode, trigger === null);
  // Saving is refused only for what the reader cannot act on here: a request in flight, a
  // read-only role, a legacy document. A half-filled form is something they can act on, so the
  // button stays live and pressing it says which fields are in the way.
  const saveDisabled = saving || !snapshot.canManage || legacy;
  // Nor is the YAML view a dead segment. A form that cannot serialise yet is a form with fields
  // to fix, and pressing YAML marks them instead of doing nothing at all. Only the legacy
  // document has a mode that is genuinely unreachable, and its own alert says why.
  const modeOptions: readonly SegmentedOption[] = [
    { value: "form", label: "Form", icon: FileText, disabled: legacy || !editor.canEditAsForm },
    { value: "yaml", label: "YAML", icon: Braces },
  ];
  const modeSwitch = (
    <SegmentedControl
      label="Editor mode"
      value={editor.mode}
      options={modeOptions}
      onChange={(value) => editor.switchMode(value === "yaml" ? "yaml" : "form")}
    />
  );
  return (
    <>
      {/* From `sm` up these live in the site header. On a phone the mode switch sits in the
          page, and the actions are a footer under the scroller so a field can move above them. */}
      <SiteHeaderActions>
        {modeSwitch}
        <Button variant="ghost" size="sm" onClick={onCancel}>
          Discard
        </Button>
        <Button
          type="submit"
          form="trigger-editor-form"
          size="sm"
          disabled={saveDisabled}
          aria-busy={saving}
        >
          {saving ? <Spinner /> : null}
          {submitLabel}
        </Button>
      </SiteHeaderActions>
      {/*
        The document decides what is missing, not the browser. Left to constraint validation an
        empty required input opens a native bubble on the first field and stops there, in the
        platform's own type, saying nothing about the daemon or the agent — which are comboboxes
        it cannot see at all. One refusal, one summary, one mark per field.

        On a phone the form is the screen under the site header. The actions are the footer, and
        the rest scrolls above them: a sticky bar over the window covered whatever field sat at
        the bottom.
      */}
      <form
        id="trigger-editor-form"
        noValidate
        className="grid gap-6 max-sm:fixed max-sm:inset-x-0 max-sm:top-12 max-sm:bottom-0 max-sm:flex max-sm:flex-col max-sm:gap-0 max-sm:overflow-hidden max-sm:bg-background max-sm:px-4 max-sm:pb-4"
        onSubmit={editor.submit}
      >
        <div className="grid gap-6 max-sm:min-h-0 max-sm:flex-1 max-sm:overflow-y-auto max-sm:py-4">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="mb-4 -ml-2.5"
            onClick={onCancel}
          >
            <ArrowLeft aria-hidden="true" /> Automations
          </Button>
          <PageHeader
            title={title}
            status={{
              label: editor.form.enabled ? "Active" : "Inactive",
              tone: editor.form.enabled ? "success" : "neutral",
            }}
            description={TRIGGER_EDITOR_DESCRIPTION}
          >
            <Button asChild variant="outline" size="sm">
              <Link to={`/o/${snapshot.organization.slug}/activity` as never}>Run history</Link>
            </Button>
            <DeleteAutomationAction
              name={trigger?.name}
              canManage={snapshot.canManage}
              busy={deleting || saving}
              onDelete={onDelete}
            />
          </PageHeader>
          <TriggerCompatibilityAlert
            legacy={legacy}
            advanced={editor.mode === "yaml" && editor.yamlOnly}
            reason={editor.mode === "yaml" ? editor.blocked : undefined}
          />
          <TriggerEditorAlerts saveError={saveError} deleteError={deleteError} />
          {editor.mode === "form" ? <TriggerRefusalSummary errors={editor.errors} /> : null}
          <div className="sm:hidden">{modeSwitch}</div>
          {editor.mode === "yaml" ? (
            <div className="grid h-160 grid-rows-[auto_minmax(0,1fr)] overflow-hidden rounded-xl border bg-card">
              <div className="flex items-center justify-between gap-2 border-b px-3 py-2">
                <span className="truncate font-mono text-xs">trigger.yaml</span>
                <CopyButton label="Trigger YAML" value={editor.yaml} />
              </div>
              <CodeEditor
                value={editor.yaml}
                language="yaml"
                readOnly={!snapshot.canManage || legacy}
                label="Trigger YAML"
                onChange={editor.setYaml}
              />
            </div>
          ) : (
            <TriggerForm
              form={editor.form}
              errors={editor.errors}
              triggerId={trigger?.id}
              snapshot={snapshot}
              onChange={editor.setForm}
            />
          )}
        </div>
        <FormActions docked>
          <Button type="button" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" disabled={saveDisabled} aria-busy={saving}>
            {saving ? <Spinner /> : null}
            {submitLabel}
          </Button>
        </FormActions>
      </form>
    </>
  );
}

function DeleteAutomationAction({
  name,
  canManage,
  busy,
  onDelete,
}: {
  name: string | undefined;
  canManage: boolean;
  busy: boolean;
  onDelete: (() => void) | undefined;
}) {
  if (onDelete === undefined || !canManage) return null;
  return (
    <ConfirmAction
      busy={busy}
      destructive
      label="Delete"
      title={`Delete ${name ?? "this automation"}?`}
      description="This automation stops. Past runs stay in the activity list."
      cancelLabel="Cancel"
      confirmLabel="Delete automation"
      onConfirm={onDelete}
    />
  );
}

function TriggerEditorAlerts({
  saveError,
  deleteError,
}: {
  saveError: string | undefined;
  deleteError: string | undefined;
}) {
  return (
    <>
      {saveError === undefined ? null : (
        <FailureAlert
          title="Trigger not saved"
          error={saveError}
          fallback="Hub couldn't save this trigger."
        />
      )}
      {deleteError === undefined ? null : (
        <FailureAlert
          title="Automation not deleted"
          error={deleteError}
          fallback="Hub couldn't delete this automation."
        />
      )}
    </>
  );
}

function triggerSubmitLabel(mode: EditorMode, creating: boolean) {
  if (mode === "yaml") return "Save YAML";
  return creating ? "Create automation" : "Save changes";
}

/**
 * The editor holds one trigger in two representations and keeps them convertible. Whether a
 * conversion is possible is a fact about the document, not an accident discovered when the reader
 * clicks: the unavailable mode is disabled and the reason is on screen, so neither switching nor
 * saving can fail with a surprise.
 */
function useTriggerEditorState(
  trigger: BrowserTrigger | null,
  snapshot: TriggerSnapshot,
  legacy: boolean,
  onSave: (yaml: string) => void,
) {
  const initialForm = trigger?.draft ?? defaultForm(snapshot);
  const initialYaml = trigger?.yaml ?? "";
  const initialProjection = useMemo(() => projectTriggerForm(initialYaml), [initialYaml]);
  const [mode, setMode] = useState<EditorMode>(
    trigger === null || (initialProjection.status === "editable" && !legacy) ? "form" : "yaml",
  );
  const [yaml, setYaml] = useState(initialYaml);
  const [form, setForm] = useState<TriggerFormValue>(() => {
    if (initialProjection.status === "editable") return initialProjection.value;
    if (trigger !== null) return initialForm;
    const template = automationTemplateFromLocation();
    return template === null ? initialForm : applyAutomationTemplate(initialForm, template);
  });
  // What the mode the reader is *not* in would receive. In form mode that is the YAML the form
  // serialises to; in YAML mode it is the form the document projects onto.
  const other = useMemo(
    () => (mode === "form" ? mergeTriggerForm(yaml, form) : projectTriggerForm(yaml)),
    [mode, yaml, form],
  );
  const blocked = other.status === "ok" || other.status === "editable" ? undefined : other.reason;
  // Nothing is marked wrong until the reader asks for something the form cannot do yet: a blank
  // new trigger is not a page of errors, it is a page nobody has filled in. Once they have asked,
  // the marks stay and follow what they type.
  const [refused, setRefused] = useState(false);
  const errors = useMemo(() => triggerFormErrors(form), [form]);
  const refuse = () => setRefused(true);
  const switchMode = (next: EditorMode) => {
    if (next === mode) return;
    if (other.status === "ok") setYaml(other.yaml);
    else if (other.status === "editable") setForm(other.value);
    else {
      refuse();
      return;
    }
    setMode(next);
    window.scrollTo({ top: 0 });
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (mode === "yaml") onSave(yaml);
    else if (other.status === "ok") onSave(other.yaml);
    else refuse();
  };
  return {
    mode,
    yaml,
    form,
    errors: refused ? errors : NO_FIELD_ERRORS,
    // Legacy workflows are explained by their own alert; repeating the schema error underneath it
    // would say the same thing twice in less useful words.
    blocked: legacy ? undefined : blocked,
    canEditAsForm: mode === "form" || other.status === "editable",
    yamlOnly: initialProjection.status === "yaml_only",
    setYaml,
    setForm,
    switchMode,
    submit,
  };
}

const NO_FIELD_ERRORS: TriggerFieldErrors = {};

/**
 * Everything standing between this form and a saved trigger, said once at the top.
 *
 * The marks beside the fields are only useful to a reader who can already see them: the field
 * in the way may be three sections below the button that was pressed, it is always off screen on
 * a phone, and one of them — the daemon, when the organization has none — has no control on the
 * page to be marked at all. The summary takes the keyboard when it arrives, so pressing a button
 * that cannot do anything yet always answers in the same place.
 */
function TriggerRefusalSummary({ errors }: { errors: TriggerFieldErrors }) {
  const reasons = Object.values(errors);
  const [first] = reasons;
  if (first === undefined) return null;
  return (
    <FailureAlert
      title="This trigger is not ready to save"
      error={reasons.length === 1 ? first : "Fix these fields and submit again."}
      fallback="This trigger is missing something the document needs."
      details={
        reasons.length === 1 ? undefined : (
          <ul className="grid gap-1">
            {reasons.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        )
      }
      focusOnArrival
    />
  );
}

/**
 * Why the form view is not available for this document, said once. The `reason` is the schema's
 * own words about the YAML on screen, which is also the reason the Form segment above is
 * disabled — a control that cannot be pressed is explained on the page, not in a tooltip.
 */
function TriggerCompatibilityAlert({
  legacy,
  advanced,
  reason,
}: {
  legacy: boolean;
  advanced: boolean;
  reason: string | undefined;
}) {
  if (!legacy && !advanced && reason === undefined) return null;
  return (
    <WarningAlert title={compatibilityTitle(legacy, advanced)}>
      {legacy ? (
        <p>
          This workflow remains runnable. Copy this YAML and use the migration guide to replace it
          with one self-contained trigger per event. Form editing is disabled.
        </p>
      ) : (
        <p>
          {advanced
            ? "This YAML uses features the form cannot represent. Edit it directly; Hub will preserve every advanced field."
            : "This YAML cannot be edited as a form until it parses against the trigger schema."}
        </p>
      )}
      {legacy || reason === undefined ? null : <p>{reason}</p>}
    </WarningAlert>
  );
}

function compatibilityTitle(legacy: boolean, advanced: boolean): string {
  if (legacy) return "Legacy multi-step workflow";
  return advanced ? "Advanced trigger" : "Form editing unavailable";
}

/** The error slot a field carries, absent while that field is fine. */
function fieldError(errors: TriggerFieldErrors, key: keyof TriggerFormValue) {
  const error = errors[key];
  return error === undefined ? {} : { error };
}

function catalogDaemon(
  daemons: TriggerSnapshot["daemons"],
  slug: string,
): TriggerSnapshot["daemons"][number] | undefined {
  if (!isAnyDaemonTarget(slug)) return daemons.find((daemon) => daemon.slug === slug);
  return daemons.find((daemon) => daemon.presence === "connected") ?? daemons[0];
}

function DaemonAffinityField({
  daemons,
  value,
  error,
  onChange,
}: {
  daemons: TriggerSnapshot["daemons"];
  value: string;
  error: string | undefined;
  onChange: (daemon: string) => void;
}) {
  if (daemons.length === 0) return null;
  const options = [
    { value: ANY_DAEMON, label: "Any", detail: "Whichever is connected" },
    ...daemons.map((daemon) => ({
      value: daemon.slug,
      label: daemon.slug,
      detail: daemon.presence === "connected" ? "Connected" : "Offline",
    })),
  ];
  return (
    <FormField
      id="trigger-daemon"
      label="Run on daemon"
      description={
        isAnyDaemonTarget(value)
          ? "This automation runs on whichever daemon is connected. If none is connected, the run waits."
          : "This automation runs on this daemon only. If that daemon is offline, the run waits."
      }
      required
      {...(error === undefined ? {} : { error })}
    >
      {(control) => (
        <Combobox
          {...control}
          required
          value={value}
          options={options}
          placeholder="Select a daemon"
          empty="No daemons found."
          onChange={(option) => onChange(option.value)}
        />
      )}
    </FormField>
  );
}

function SingleAgentDeadlines({
  form,
  errors,
  onChange,
}: {
  form: TriggerFormValue;
  errors: TriggerFieldErrors;
  onChange: (key: TriggerTextField) => (value: string) => void;
}) {
  if (form.flow !== undefined) return null;
  return (
    <>
      <FormField
        id="trigger-max-runtime"
        label="Maximum runtime"
        description="Hard deadline for the agent, for example 2h."
        kind="text"
        name="maxRuntime"
        value={form.maxRuntime}
        onChange={onChange("maxRuntime")}
        required
        {...fieldError(errors, "maxRuntime")}
      />
      <FormField
        id="trigger-idle-timeout"
        label="Idle timeout"
        description="Stop an unresponsive agent, for example 10m."
        kind="text"
        name="idleTimeout"
        value={form.idleTimeout}
        onChange={onChange("idleTimeout")}
        required
        {...fieldError(errors, "idleTimeout")}
      />
    </>
  );
}

function applyReactionFlow(
  form: TriggerFormValue,
  flow: ReactionFlow.Reaction[],
): TriggerFormValue {
  if (ReactionFlow.isSingleAgent(flow)) {
    const [agent] = flow;
    if (agent?.type === "agent") {
      const { flow: _flow, ...withoutFlow } = form;
      return {
        ...withoutFlow,
        agent: agent.agent,
        mode: agent.mode,
        thinkingOptionId: agent.thinkingOptionId,
        cursorFast: agent.cursorFast,
        providerOptions: agent.providerOptions,
        continuationMode: agent.continuationMode,
        continuationKey: agent.continuationKey,
        githubConnection: agent.githubConnection,
        githubRepositories: agent.githubRepositories,
        githubPermissions: agent.githubPermissions,
        githubDuration: agent.githubDuration,
        githubRenew: agent.githubRenew,
        prompt: agent.prompt,
        maxRuntime: agent.maxRuntime,
        idleTimeout: agent.idleTimeout,
        slackAgent: agent.slackAgent,
        outputs: agent.outputs ?? [],
      };
    }
  }
  return { ...form, flow };
}

function connectionChoices(
  connection: "required" | "optional" | "none",
  connections: readonly { slug: string; label: string }[],
): ComboboxOption[] {
  const options = connections.map((item) => ({ value: item.slug, label: item.label }));
  if (connection !== "optional") return options;
  return [
    { value: "", label: message(undefined, "trigger.connection.organizationBot") },
    ...options,
  ];
}

function connectionDescription(connection: "required" | "optional" | "none"): string {
  if (connection === "optional") return message(undefined, "trigger.connection.optional");
  return "The organization connection that receives the event.";
}

function TriggerForm({
  form,
  errors,
  triggerId,
  snapshot,
  onChange,
}: {
  form: TriggerFormValue;
  /** What each field still needs, once the reader has asked for something it blocks. */
  errors: TriggerFieldErrors;
  triggerId: string | undefined;
  snapshot: TriggerSnapshot;
  onChange: (value: TriggerFormValue) => void;
}) {
  const definition = eventDefinition(form.event);
  const { provider } = definition;
  const connections = snapshot.connections.filter((connection) => connection.provider === provider);
  const githubConnections = snapshot.connections.filter(
    (connection) => connection.provider === "github",
  );
  const connectionOptions = connectionChoices(definition.connection, connections);
  const githubConnectionOptions = [
    { value: "", label: "Do not inject a GitHub token" },
    ...githubConnections.map((connection) => ({
      value: connection.slug,
      label: connection.label,
    })),
  ];
  const githubEnabled = form.githubConnection !== "";
  const events = selectedTriggerEvents(form);
  const showSlackAgent = eventsAllowSlackAgent(events);
  const [githubExpanded, setGithubExpanded] = useState(githubEnabled);
  const [optionsExpanded, setOptionsExpanded] = useState(false);
  const update = <Key extends keyof TriggerFormValue>(key: Key, value: TriggerFormValue[Key]) =>
    onChange({ ...form, [key]: value });
  const text = (key: TriggerTextField) => (value: string) => update(key, value);
  const selectedDaemon = catalogDaemon(snapshot.daemons, form.daemon);
  const noDaemons = snapshot.daemons.length === 0;
  const providerCatalog = useDaemonProviderCatalog(
    snapshot.organization.slug,
    selectedDaemon?.id,
    form.cwd,
  );
  return (
    <div className="grid gap-6">
      <Card>
        <div className="grid gap-4 sm:grid-cols-2">
          <FormField
            id="trigger-name"
            label="Name"
            description="Lowercase identifier with hyphens, for example slack-triage."
            kind="text"
            name="name"
            value={form.name}
            onChange={text("name")}
            required
            {...fieldError(errors, "name")}
          />
          <FormField
            id="trigger-id"
            label="Trigger ID"
            description="Immutable identifier within this organization."
            kind="text"
            name="id"
            value={triggerId ?? "Assigned when saved"}
            disabled
          />
        </div>
        <CheckboxField
          id="trigger-enabled"
          label="Active"
          description="An inactive automation keeps its configuration and stops responding to events."
          checked={form.enabled}
          onChange={(checked) => update("enabled", checked)}
        />
        <DaemonAffinityField
          daemons={snapshot.daemons}
          value={form.daemon}
          error={errors.daemon}
          onChange={(daemon) =>
            onChange({
              ...form,
              daemon,
              agent: "",
              mode: "",
              thinkingOptionId: "",
              cursorFast: "",
              providerOptions: "",
            })
          }
        />
      </Card>

      {/*
        The four decisions a trigger is made of, in the order the run makes them: what arrives,
        who may send it, where it lands, what runs there. A step whose decision does not exist —
        a manual run has no audience, and several events keep who may send each one inside that
        event — is not rendered, and `Steps` renumbers the rest.
      */}
      <Steps>
        <Card title={EDITOR_STEPS.event.title} description={EDITOR_STEPS.event.description}>
          <div className="grid gap-4 sm:grid-cols-2">
            <FormField id="trigger-event" label="When this happens">
              {(control) => (
                <Combobox
                  {...control}
                  value={form.event}
                  options={EVENT_OPTIONS}
                  placeholder="Select an event"
                  empty="No events found."
                  onChange={(option) =>
                    onChange(changeTriggerEvent(form, parseEditorEvent(option.value)))
                  }
                />
              )}
            </FormField>
            {definition.origin === "hub" ? null : (
              <FormField
                id="trigger-connection"
                label="Connection"
                description={connectionDescription(definition.connection)}
                required={definition.connection === "required"}
                {...fieldError(errors, "connection")}
              >
                {(control) => (
                  <Combobox
                    {...control}
                    required={definition.connection === "required"}
                    value={form.connection}
                    options={connectionOptions}
                    placeholder="Select a connection"
                    empty="No connections found."
                    onChange={(option) => {
                      // Channel ids belong to one Slack workspace
                      if (
                        eventDefinition(form.event).provider === "slack" &&
                        option.value !== form.connection
                      ) {
                        onChange({
                          ...form,
                          connection: option.value,
                          channels: "",
                          eventChannels: {},
                        });
                        return;
                      }

                      update("connection", option.value);
                    }}
                  />
                )}
              </FormField>
            )}
          </div>
          <AdditionalEvents form={form} onChange={onChange} />
          <EventFields
            value={form}
            errors={errors}
            organizationSlug={snapshot.organization.slug}
            onChange={onChange}
          />
        </Card>

        {audienceStep(form, onChange)}

        <Card
          title={EDITOR_STEPS.target.title}
          description={noDaemons ? NO_DAEMON_DESCRIPTION : EDITOR_STEPS.target.description}
          {...(noDaemons
            ? {
                action: (
                  <Button asChild variant="outline" size="sm">
                    <Link to={`/o/${snapshot.organization.slug}/daemons` as never}>
                      Go to Daemons
                    </Link>
                  </Button>
                ),
              }
            : {})}
        >
          {noDaemons || selectedDaemon === undefined ? null : (
            <div className="grid gap-4 sm:grid-cols-2">
              <FormField
                id="trigger-cwd"
                label="Working directory"
                description="Absolute path of the checkout on the daemon, for example /home/you/repo. The agents you can run are read from there."
                kind="text"
                name="cwd"
                value={form.cwd}
                onChange={text("cwd")}
                required
                {...fieldError(errors, "cwd")}
              />
              <SingleAgentDeadlines form={form} errors={errors} onChange={text} />
              <WorktreeFields
                value={form.worktree}
                onChange={(worktree) => update("worktree", worktree)}
                {...fieldError(errors, "worktree")}
              />
            </div>
          )}
          <LocaleField
            value={form.locale}
            onChange={(locale) => update("locale", locale)}
            {...fieldError(errors, "locale")}
          />
        </Card>

        {/*
          The agent step keeps its place while it waits: its models are the selected daemon's own
          answer, so before there is a daemon the step says what it is waiting for rather than
          disappearing and taking the shape of the trigger with it.
        */}
        <Card
          title={EDITOR_STEPS.agent.title}
          description={agentCardDescription(selectedDaemon !== undefined, form.flow !== undefined)}
        >
          {selectedDaemon !== undefined && form.flow !== undefined ? (
            <ReactionFlowEditor
              flow={form.flow}
              errors={errors}
              entries={providerCatalog.entries}
              loading={providerCatalog.loading}
              githubConnectionOptions={githubConnectionOptions}
              showSlackAgent={showSlackAgent}
              onChange={(flow) => onChange(applyReactionFlow(form, flow))}
            />
          ) : null}
          {selectedDaemon !== undefined && form.flow === undefined ? (
            <>
              <div className="grid gap-4 sm:grid-cols-2">
                <ProviderCatalogFields
                  form={form}
                  errors={errors}
                  entries={providerCatalog.entries}
                  loading={providerCatalog.loading}
                  onChange={onChange}
                />
              </div>
              {providerCatalog.loading ? (
                <LoadingLine>{`Loading providers from ${selectedDaemon.slug}…`}</LoadingLine>
              ) : null}
              {providerCatalog.error === undefined ? null : (
                <FailureAlert
                  title="Providers unavailable"
                  error={providerCatalog.error}
                  fallback="Hub couldn't load this daemon's providers."
                  onRetry={providerCatalog.refresh}
                />
              )}
              <SegmentedControl
                label="Agent continuity"
                description="Agent continuity"
                value={form.continuationMode}
                onChange={text("continuationMode")}
                options={[
                  {
                    value: "conversation",
                    label: "Same conversation",
                    hint: "Continue the same agent for this conversation. Events without a conversation start a new agent. Archived workspaces are restored.",
                  },
                  {
                    value: "key",
                    label: "Custom key",
                    hint: "Arrivals with the same key in this project share an agent. Agent and workspace settings must match.",
                  },
                  {
                    value: "new",
                    label: "New agent",
                    hint: "Create a separate agent for every request.",
                  },
                ]}
              />
              {form.continuationMode === "key" ? (
                <FormField
                  id="trigger-continuation-key"
                  label="Continuation key"
                  kind="text"
                  name="continuationKey"
                  value={form.continuationKey}
                  onChange={text("continuationKey")}
                  description="A key or expression, for example ${{ paseo.inputs.ticket }}."
                  required
                  {...fieldError(errors, "continuationKey")}
                />
              ) : null}
              <InstructionsEditor
                id="trigger-prompt"
                value={form.prompt}
                onChange={(prompt) => update("prompt", prompt)}
                {...fieldError(errors, "prompt")}
              />
              {showSlackAgent ? (
                <SlackAgentFields
                  idPrefix="trigger"
                  value={form.slackAgent}
                  onChange={(slackAgent) => update("slackAgent", slackAgent)}
                  {...fieldError(errors, "slackAgent")}
                />
              ) : null}
              <OutputFields
                idPrefix="trigger-output"
                value={form.outputs}
                onChange={(outputs) => update("outputs", outputs)}
                {...fieldError(errors, "outputs")}
              />
              <Disclosure
                id="trigger-provider-options"
                open={optionsExpanded}
                onOpenChange={setOptionsExpanded}
                title="Advanced provider options"
                description="Fields the form does not model, passed through to the provider."
              >
                <FormField
                  id="trigger-provider-options-json"
                  label="Provider options (JSON)"
                  description="Passed to the provider on your daemon. YAML-only agent fields remain untouched."
                  kind="multiline"
                  name="providerOptions"
                  value={form.providerOptions}
                  onChange={text("providerOptions")}
                  placeholder={'{"sandbox_mode":"workspace-write"}'}
                  {...fieldError(errors, "providerOptions")}
                />
              </Disclosure>
              <Disclosure
                id="trigger-github"
                open={eventDefinition(form.event).provider === "github" || githubExpanded}
                onOpenChange={setGithubExpanded}
                title="GitHub access"
                description="Give the run a short-lived token scoped to the repositories you name."
              >
                <div className="grid gap-4 sm:grid-cols-2">
                  <FormField
                    id="trigger-github-connection"
                    label="GitHub connection"
                    description="Mints a short-lived, restricted GH_TOKEN for this run."
                  >
                    {(control) => (
                      <Combobox
                        {...control}
                        value={form.githubConnection}
                        options={githubConnectionOptions}
                        placeholder="Select a GitHub connection"
                        empty="No GitHub connections found."
                        onChange={(option) => update("githubConnection", option.value)}
                      />
                    )}
                  </FormField>
                  {githubEnabled ? (
                    <>
                      <FormField
                        id="trigger-github-repositories"
                        label="GitHub repositories"
                        description="Comma-separated owner/repository names."
                        kind="text"
                        name="githubRepositories"
                        value={form.githubRepositories}
                        onChange={text("githubRepositories")}
                        required
                      />
                      <FormField
                        id="trigger-github-duration"
                        label="GitHub token lifetime"
                        description="At most 1h."
                        kind="text"
                        name="githubDuration"
                        value={form.githubDuration}
                        onChange={text("githubDuration")}
                        required
                      />
                      <FormField
                        id="trigger-github-permissions"
                        label="GitHub permissions (JSON)"
                        description="Defaults to read-only repository contents when empty."
                        kind="multiline"
                        name="githubPermissions"
                        value={form.githubPermissions}
                        onChange={text("githubPermissions")}
                        placeholder={'{"contents":"write","pull_requests":"write"}'}
                        {...fieldError(errors, "githubPermissions")}
                      />
                      <CheckboxField
                        id="trigger-github-renew"
                        label="Renew the GitHub token while the run is active"
                        description="Git fetches a fresh token with the same repositories and permissions when the current one nears its lifetime."
                        checked={form.githubRenew}
                        onChange={(checked) => update("githubRenew", checked)}
                      />
                    </>
                  ) : null}
                </div>
              </Disclosure>
              <AddReaction
                onAdd={(kind) =>
                  onChange({
                    ...form,
                    flow: ReactionFlow.start(
                      {
                        agent: form.agent,
                        mode: form.mode,
                        thinkingOptionId: form.thinkingOptionId,
                        cursorFast: form.cursorFast,
                        providerOptions: form.providerOptions,
                        continuationMode: form.continuationMode,
                        continuationKey: form.continuationKey,
                        githubConnection: form.githubConnection,
                        githubRepositories: form.githubRepositories,
                        githubPermissions: form.githubPermissions,
                        githubDuration: form.githubDuration,
                        githubRenew: form.githubRenew,
                        prompt: form.prompt,
                        maxRuntime: form.maxRuntime,
                        idleTimeout: form.idleTimeout,
                        slackAgent: form.slackAgent,
                        outputs: form.outputs ?? [],
                      },
                      kind,
                    ),
                  })
                }
              />
            </>
          ) : null}
          {selectedDaemon === undefined ? null : (
            <GuardrailFields
              value={form.guardrails}
              onChange={(guardrails) => update("guardrails", guardrails)}
              {...fieldError(errors, "guardrails")}
            />
          )}
        </Card>
      </Steps>

      <Card>
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <LockKeyhole aria-hidden="true" className="size-4 shrink-0 text-link" />
          Hub launches the agent on your daemon. Keys, provider configuration, and sandboxing stay
          on your compute.
        </p>
      </Card>
    </div>
  );
}

/**
 * The audience step, or nothing when the event has no sender or each event asks on its own.
 *
 * Returning null here, rather than a component that renders null, is what lets `Steps` drop the
 * step and renumber the ones after it.
 */
function audienceStep(
  form: TriggerFormValue,
  onChange: (value: TriggerFormValue) => void,
): ReactNode {
  if (eventDefinition(form.event).origin === "hub") return null;
  if (selectedTriggerEvents(form).length > 1) return null;
  return (
    <Card title={EDITOR_STEPS.access.title} description={EDITOR_STEPS.access.description}>
      <AudienceFields form={form} onChange={onChange} />
    </Card>
  );
}

const FAST_OPTIONS: readonly SegmentedOption[] = [
  { value: "false", label: "Off" },
  { value: "true", label: "On" },
];

function cursorAgent(agent: string): boolean {
  const provider = agent
    .slice(0, agent.indexOf("/") < 0 ? agent.length : agent.indexOf("/"))
    .trim();
  return provider === "cursor";
}

function AdditionalEvents({
  form,
  onChange,
}: {
  form: TriggerFormValue;
  onChange: (value: TriggerFormValue) => void;
}) {
  const current = eventDefinition(form.event);
  if (current.origin === "hub") return null;
  const siblings = EDITOR_EVENTS.filter((event) => {
    if (event === form.event) return false;
    const definition = eventDefinition(event);
    return definition.provider === current.provider && definition.origin !== "hub";
  });
  if (siblings.length === 0) return null;
  const selected = new Set(form.events);
  return (
    <div className="grid gap-3">
      {siblings.map((event) => (
        <CheckboxField
          key={event}
          id={`trigger-also-${event}`}
          label={eventDefinition(event).label}
          description="Also run for this event."
          checked={selected.has(event)}
          onChange={(checked) => onChange(toggleTriggerEvent(form, event, checked))}
        />
      ))}
    </div>
  );
}

/**
 * The trigger editor before the snapshot arrives. The back link, the step titles, and the page
 * description are the same every time, so they render for real; only the trigger's own name and
 * field values are placeholders.
 */
function TriggerEditorSkeleton() {
  return (
    <div aria-busy="true">
      <Button variant="ghost" size="sm" className="mb-4 -ml-2.5" disabled>
        <ArrowLeft aria-hidden="true" /> Automations
      </Button>
      <PageHeaderSkeleton description={TRIGGER_EDITOR_DESCRIPTION} />
      <div className="grid gap-6">
        <Card>
          <div className="grid gap-4 sm:grid-cols-2">
            <FieldSkeleton />
            <FieldSkeleton />
          </div>
        </Card>
        <Steps>
          {Object.values(EDITOR_STEPS).map((step) => (
            <Card key={step.title} title={step.title} description={step.description}>
              <div className="grid gap-4 sm:grid-cols-2">
                <FieldSkeleton />
                <FieldSkeleton />
              </div>
            </Card>
          ))}
        </Steps>
      </div>
    </div>
  );
}

/**
 * The four decisions a trigger is made of, named once. The form renders them as steps and the
 * skeleton stands in for them, so a reader waiting for a snapshot already sees the shape of the
 * trigger they are about to fill in.
 */
const EDITOR_STEPS = {
  event: {
    title: "The event",
    description: "What starts the agent.",
  },
  access: {
    title: "Who can invoke it",
    description: message(undefined, "trigger.audience.description"),
  },
  target: {
    title: "Where it runs",
    description: "The checkout on the daemon this automation runs on.",
  },
  agent: {
    title: "What runs there",
    description:
      "The agent, its model, and the instructions it is given. Add a wait or a condition when the run needs more than the agent.",
  },
} as const;

/**
 * Copy for the reaction card. A flow explains order; a single agent keeps the original sentence.
 *
 * @param hasDaemon - Whether a daemon is selected
 * @param hasFlow - Whether the form is editing more than one reaction
 * @returns The card description
 */
function agentCardDescription(hasDaemon: boolean, hasFlow: boolean): string {
  if (!hasDaemon) return NO_AGENT_DESCRIPTION;
  if (hasFlow) {
    return "Reactions run in order. A condition takes the true branch or the false branch.";
  }
  return EDITOR_STEPS.agent.description;
}

/** What the step says while the decision above it is still missing. */
const NO_DAEMON_DESCRIPTION =
  "No daemon is connected to this organization yet, and a trigger runs on a daemon.";
const NO_AGENT_DESCRIPTION =
  "Choose a daemon first. The agents you can run are the ones it reports.";

function ProviderCatalogFields({
  form,
  errors,
  entries,
  loading,
  onChange,
}: {
  form: TriggerFormValue;
  errors: TriggerFieldErrors;
  entries: HubProviderSnapshotEntry[] | undefined;
  loading: boolean;
  onChange: (value: TriggerFormValue) => void;
}) {
  const selected = selectedProviderModel(entries, form.agent);
  // A provider the daemon cannot run unattended is not offered: Hub sends a tool policy with every
  // run, and the daemon refuses the policy at launch for any provider outside that set.
  const agentOptions = (entries ?? []).flatMap((entry) =>
    entry.status !== "ready" || !entry.enabled || !supportsUnattendedRuns(entry.provider)
      ? []
      : (entry.models ?? [])
          .filter((model) => model.isSelectable !== false)
          .map((model) => ({
            value: `${entry.provider}/${model.id}`,
            label: model.label,
            detail: `${entry.label ?? entry.provider} · ${entry.provider}/${model.id}`,
            keywords: [model.label, entry.label ?? entry.provider, model.id],
          })),
  ) satisfies ComboboxOption[];
  const modeOptions = (selected.entry?.modes ?? []).map((mode) => ({
    value: mode.id,
    label: mode.label,
  }));
  const thinkingOptions = (selected.model?.thinkingOptions ?? []).map((option) => ({
    value: option.id,
    label: option.label,
  }));
  return (
    <>
      <FormField
        id="trigger-agent"
        label="Agent"
        description="Models the selected daemon can run unattended: Claude, Codex, Cursor, or OpenCode."
        required
        {...fieldError(errors, "agent")}
      >
        {(control) => (
          <Combobox
            {...control}
            required
            loading={loading}
            value={form.agent}
            options={agentOptions}
            placeholder="Select a model"
            searchPlaceholder="Search models…"
            empty="No models found."
            onChange={(option) =>
              onChange({
                ...form,
                agent: option.value,
                mode: "",
                thinkingOptionId: "",
                cursorFast: cursorAgent(option.value) ? form.cursorFast || "false" : "",
              })
            }
          />
        )}
      </FormField>
      <FormField
        id="trigger-mode"
        label="Execution mode"
        description="Modes reported for the selected provider."
        required
        {...fieldError(errors, "mode")}
      >
        {(control) => (
          <Combobox
            {...control}
            required
            value={form.mode}
            options={modeOptions}
            placeholder="Select a mode"
            empty="No modes found."
            onChange={(option) => onChange({ ...form, mode: option.value })}
          />
        )}
      </FormField>
      {cursorAgent(form.agent) ? (
        <FormField id="trigger-fast" label="Fast" description="Off is the normal model.">
          {() => (
            <SegmentedControl
              label="Fast"
              value={form.cursorFast === "true" ? "true" : "false"}
              options={FAST_OPTIONS}
              onChange={(cursorFast) => onChange({ ...form, cursorFast })}
            />
          )}
        </FormField>
      ) : null}
      {thinkingOptions.length === 0 ? null : (
        <FormField
          id="trigger-thinking"
          label="Thinking"
          description="Thinking options reported for the selected model."
          required
        >
          {(control) => (
            <Combobox
              {...control}
              required
              value={form.thinkingOptionId}
              options={thinkingOptions}
              placeholder="Select a thinking option"
              empty="No thinking options found."
              onChange={(option) => onChange({ ...form, thinkingOptionId: option.value })}
            />
          )}
        </FormField>
      )}
    </>
  );
}

function useDaemonProviderCatalog(
  organizationSlug: string,
  daemonId: string | undefined,
  cwd: string,
) {
  const load = useServerFn(daemonProviderSnapshot);
  const queryKey = ["daemon-provider-snapshot", organizationSlug, daemonId, cwd] as const;
  const enabled = daemonId !== undefined && cwd.trim() !== "";
  const query = useSnapshotQuery({
    queryKey,
    enabled,
    queryFn: () =>
      load({
        data: { organizationSlug, daemonId: daemonId!, cwd: cwd.trim(), refresh: true },
      }),
  });
  const entries = query.data?.entries;
  const providerErrors = (entries ?? [])
    .filter((entry) => entry.status === "error")
    .map((entry) => `${entry.label ?? entry.provider}: ${entry.error ?? "unavailable"}`);
  const providerError = providerErrors.length > 0 ? providerErrors.join(" ") : undefined;
  return {
    entries,
    loading: query.isFetching,
    error:
      query.status === "error"
        ? (query.error ?? "Hub couldn't load this daemon's providers.")
        : providerError,
    refresh: query.refetch,
  };
}

/**
 * A new trigger starts from what the organization already has: its Slack workspace, its daemon.
 * The working directory is the one thing nobody but the reader knows — a prefilled path that does
 * not exist on the daemon was accepted as it was, and the first run failed on it — so it stays
 * empty until they type the real one.
 */
function defaultForm(snapshot: TriggerSnapshot): TriggerFormValue {
  const slack = snapshot.connections.find(({ provider }) => provider === "slack");
  const daemon =
    snapshot.daemons.find(({ presence }) => presence === "connected") ?? snapshot.daemons[0];
  return {
    name: "new-trigger",
    enabled: true,
    event: slack === undefined ? "manual.run" : "slack.mention",
    connection: slack?.slug ?? "",
    allowedUsers: "*",
    qualifiers: {},
    daemon: daemon?.slug ?? "",
    cwd: "",
    agent: "",
    mode: "",
    thinkingOptionId: "",
    cursorFast: "",
    providerOptions: "",
    events: [slack === undefined ? "manual.run" : "slack.mention"],
    includeBots: false,
    continuationMode: "conversation",
    continuationKey: "",
    maxRuntime: "2h",
    idleTimeout: "10m",
    githubConnection: "",
    githubRepositories: "",
    githubPermissions: "",
    githubDuration: "1h",
    githubRenew: false,
    channels: "",
    locale: "",
    outputs: [],
    webhookSecret: "",
    guardrails: [],
    worktree: emptyWorktree(),
    slackAgent: blankSlackAgentDraft(),
    prompt: textInstructions(
      "Handle this request in the originating conversation.\n\nWhen hub.reply is available, use it for useful progress updates and your final user-facing response. Call hub.finish_execution once the request is complete.\n\nRequest:\n${{ paseo.prompt }}",
    ),
  };
}
