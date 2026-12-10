import { HUB_MCP_SERVER } from "../../execution-capabilities/hub-server.js";
import { formatShortElapsed, message } from "../../i18n/messages.js";

/** Id of the one row the Hub draws by itself while the model has not published a stage. */
export const AUTO_PROGRESS_ROW_ID = "hub:work";

/** What an agent action is, as far as a reader of the card needs to know. */
export type ActionKind =
  | { kind: "shell" }
  | { kind: "read" }
  | { kind: "search" }
  | { kind: "edit" }
  | { kind: "web" }
  | { kind: "mcp"; server: string }
  | { kind: "other" };

/** Prefixes with which an agent runtime names a tool of the Hub's own MCP server. */
const HUB_TOOL_PREFIXES = [`mcp__${HUB_MCP_SERVER}__`, `${HUB_MCP_SERVER}__`, `${HUB_MCP_SERVER}_`];

const SHELL_TOOLS = new Set(["bash", "shell", "sh", "exec", "terminal", "command", "run_command"]);
const READ_TOOLS = new Set(["read", "read_file", "view", "cat"]);
const SEARCH_TOOLS = new Set(["grep", "glob", "search", "find", "list", "ls", "codesearch"]);
const EDIT_TOOLS = new Set(["edit", "write", "patch", "apply_patch", "multiedit"]);
const WEB_TOOLS = new Set(["webfetch", "websearch", "fetch"]);

/**
 * Whether a tool is part of the Hub's own surface (reply, `slack_stage`, `finish_execution`).
 *
 * Those tools are how the card itself is written, so a row for them would show the card
 * describing its own plumbing.
 *
 * @param name - Tool name as the agent runtime reported it
 * @returns True when the tool belongs to the Hub MCP server
 */
export function isHubSurfaceTool(name: string): boolean {
  const lowered = name.trim().toLowerCase();
  if (lowered.startsWith(`${HUB_MCP_SERVER}.`) || lowered.startsWith(`${HUB_MCP_SERVER}:`)) {
    return true;
  }
  return HUB_TOOL_PREFIXES.some((prefix) => lowered.startsWith(prefix));
}

/**
 * Sorts a tool call into the kind of action a person understands.
 *
 * An MCP tool the runtime names `<server>_<tool>` (or `mcp__<server>__<tool>`) is a query to
 * that server. The tool name and its arguments never reach the card.
 *
 * @param name - Tool name as the agent runtime reported it
 * @returns The action kind
 */
export function classifyAction(name: string): ActionKind {
  const lowered = name.trim().toLowerCase();
  const prefixed = /^mcp__(.+?)__/u.exec(lowered);
  if (prefixed?.[1] !== undefined) return { kind: "mcp", server: prefixed[1] };
  if (SHELL_TOOLS.has(lowered)) return { kind: "shell" };
  if (READ_TOOLS.has(lowered)) return { kind: "read" };
  if (SEARCH_TOOLS.has(lowered)) return { kind: "search" };
  if (EDIT_TOOLS.has(lowered)) return { kind: "edit" };
  if (WEB_TOOLS.has(lowered)) return { kind: "web" };
  const separator = lowered.indexOf("_");
  if (separator > 0) return { kind: "mcp", server: lowered.slice(0, separator) };
  return { kind: "other" };
}

/**
 * Whether two actions would read the same on the card, so they group into one count.
 *
 * @param left - Earlier action
 * @param right - Later action
 * @returns True when the label is identical
 */
export function sameAction(left: ActionKind, right: ActionKind): boolean {
  if (left.kind !== right.kind) return false;
  return left.kind !== "mcp" || (right.kind === "mcp" && left.server === right.server);
}

/**
 * The title of the automatic row, in the trigger's locale.
 *
 * @param locale - Locale of the trigger, or undefined for English
 * @param action - Kind of the latest action
 * @param count - How many actions of that kind came in a row
 * @returns A readable sentence such as `Executando comandos (3)`
 */
export function actionTitle(locale: string | undefined, action: ActionKind, count: number): string {
  const params = { count };
  if (action.kind === "mcp") {
    return message(locale, "progress.mcp", {
      ...params,
      server: action.server,
    });
  }
  return message(locale, `progress.${action.kind}`, params);
}

/**
 * The one detail the automatic row carries, rebuilt in full from the totals each time.
 *
 * @param locale - Locale of the trigger, or undefined for English
 * @param actions - Every action of the run so far
 * @param elapsedMs - Time since the first action
 * @returns Text such as `3 ações · 12 s`
 */
export function actionSummary(
  locale: string | undefined,
  actions: number,
  elapsedMs: number,
): string {
  return message(locale, "progress.summary", {
    count: actions,
    duration: formatShortElapsed(elapsedMs),
  });
}
