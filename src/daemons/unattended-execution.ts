import type { JsonValue } from "../config/compiler.js";
import { message } from "../i18n/messages.js";

/**
 * Provider options for one Hub execution.
 *
 * OpenCode's `question` tool blocks until someone answers in the agent chat.
 * Nobody is there, so the permission is `deny` unless the trigger allowed it.
 * Claude's equivalent is `AskUserQuestion`, removed through `disallowedTools`.
 * A trigger re-enables the tool with `allow_questions: true`, or, for OpenCode,
 * by setting `permission.question` to `allow` or `ask`.
 */
export function executionProviderOptions(input: {
  provider: string;
  options?: Readonly<Record<string, JsonValue>> | undefined;
  deniedTools?: readonly string[] | undefined;
  allowQuestions?: boolean | undefined;
}): Record<string, JsonValue> | undefined {
  const next: Record<string, JsonValue> =
    input.options === undefined ? {} : { ...structuredClone(input.options) };
  if (input.deniedTools !== undefined) next["disallowedTools"] = [...input.deniedTools];
  if (shouldDenyInteractiveQuestions(input)) denyInteractiveQuestion(input.provider, next);
  return Object.keys(next).length === 0 ? undefined : next;
}

/**
 * Whether this launch must not wait on an interactive question.
 *
 * @param input - Provider, authored options, and the trigger's opt-in
 * @returns True when the question tool stays unavailable
 */
export function shouldDenyInteractiveQuestions(input: {
  provider: string;
  options?: Readonly<Record<string, JsonValue>> | undefined;
  allowQuestions?: boolean | undefined;
}): boolean {
  if (input.provider === "opencode") {
    const action = openCodeQuestionAction(input.options);
    if (action === "allow" || action === "ask") return false;
    if (action === "deny") return true;
  }
  return input.allowQuestions !== true;
}

/**
 * The prompt the daemon delivers for one Hub turn.
 *
 * The authored prompt stays intact. When the question tool is unavailable, a
 * short note tells the agent to ask in the origin conversation and end the turn.
 *
 * @param input - Authored prompt and the launch that frames it
 * @returns The text sent to the agent
 */
export function promptDeliveredToAgent(input: {
  prompt: string;
  executionId?: string | undefined;
  hasContinuation?: boolean | undefined;
  continuationKey?: string | null | undefined;
  locale?: string | undefined;
  provider?: string | undefined;
  providerOptions?: Readonly<Record<string, JsonValue>> | undefined;
  allowQuestions?: boolean | undefined;
}): string {
  const parts: string[] = [];
  if (
    shouldDenyInteractiveQuestions({
      provider: input.provider ?? "opencode",
      options: input.providerOptions,
      allowQuestions: input.allowQuestions,
    })
  ) {
    const note = message(input.locale, "agent.question.unattended");
    const resumes =
      typeof input.continuationKey === "string" && input.continuationKey.length > 0
        ? ` ${message(input.locale, "agent.question.resumes")}`
        : "";
    parts.push(`${note}${resumes}`);
  }
  if (input.hasContinuation === true) {
    parts.push(
      `Hub execution: ${input.executionId ?? ""}\nUse this executionId for Hub tool calls for this request.`,
    );
  }
  parts.push(input.prompt);
  return parts.join("\n\n");
}

function denyInteractiveQuestion(provider: string, options: Record<string, JsonValue>): void {
  if (provider === "opencode") {
    if (openCodeQuestionAction(options) !== undefined) return;
    const current = options["permission"];
    const permission = isJsonRecord(current) ? { ...current } : {};
    permission["question"] = "deny";
    options["permission"] = permission;
    return;
  }
  if (provider === "claude") {
    const denied = stringList(options["disallowedTools"]);
    if (!denied.includes("AskUserQuestion")) denied.push("AskUserQuestion");
    options["disallowedTools"] = denied;
  }
}

function openCodeQuestionAction(
  options: Readonly<Record<string, JsonValue>> | undefined,
): "ask" | "allow" | "deny" | undefined {
  const permission = options?.["permission"];
  if (permission === "ask" || permission === "allow" || permission === "deny") return permission;
  if (!isJsonRecord(permission)) return undefined;
  const question = permission["question"];
  if (question === "ask" || question === "allow" || question === "deny") return question;
  return undefined;
}

function isJsonRecord(value: JsonValue | undefined): value is Record<string, JsonValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringList(value: JsonValue | undefined): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}
