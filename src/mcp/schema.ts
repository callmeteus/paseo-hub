import { z } from "zod";
import type { Expression } from "../workflows/expression.js";
import { expandApproverSource } from "./expand-approvers.js";

/**
 * MCP servers declared on a trigger run or a flow agent.
 *
 * A server is either a streamable HTTP endpoint (`url`) or a process the daemon
 * starts (`command`). The two forms are exclusive. `hub` is reserved for the
 * Hub's own server. Header and environment values are templates: `${{ env.NAME }}`
 * and `${var:NAME}` are read from the execution environment when the agent
 * session is created. The resolved values are not stored on the trigger.
 * See docs/trigger-mcp-servers.md.
 */
const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

/** Longest a person may take to answer an MCP confirmation. */
export const MAX_ELICITATION_TIMEOUT_SECONDS = 1_200;

/**
 * Who may release an MCP confirmation, and for how long the card stays usable.
 *
 * `approvers` is a list, or one expression such as `${{ values.operators }}`.
 * Each entry is an id, a username, `*`, `<plugin>:<argument>`, or text that
 * contains `${{ values.NAME }}`. A list value expands to one entry per item.
 * Absent means only the person whose message started the run.
 * See docs/trigger-mcp-servers.md and docs/trigger-values.md.
 */
const ApproverEntriesSchema = z.union([z.array(z.string().min(1)).min(1), z.string().min(1)]);

const McpElicitationPolicySchema = z
  .object({
    approvers: ApproverEntriesSchema.optional(),
    timeout_seconds: z.number().int().min(30).max(MAX_ELICITATION_TIMEOUT_SECONDS).optional(),
  })
  .strict();

const DeclaredMcpServerSchema = z
  .object({
    url: z.string().min(1).optional(),
    headers: z.record(z.string().min(1), z.string().min(1)).optional(),
    command: z.string().min(1).optional(),
    args: z.array(z.string().min(1)).optional(),
    env: z.record(z.string().min(1), z.string()).optional(),
    cwd: z.string().min(1).optional(),
    required_tools: z.array(z.string().min(1)).optional(),
    /** Confirmation policy when this server asks before acting. */
    elicitation: McpElicitationPolicySchema.optional(),
  })
  .strict();

export const DeclaredMcpServersSchema = z
  .record(z.string().min(1), DeclaredMcpServerSchema)
  .superRefine((servers, context) => {
    for (const [name, server] of Object.entries(servers))
      refineDeclaredServer(name, server, context);
  });

export interface CompiledElicitationPolicy {
  approvers?: readonly string[] | undefined;
  timeoutSeconds?: number | undefined;
}

export interface CompiledHttpMcpServer {
  url: string;
  headers?: Readonly<Record<string, string>> | undefined;
  requiredTools?: readonly string[] | undefined;
  elicitation?: CompiledElicitationPolicy | undefined;
}

export interface CompiledStdioMcpServer {
  command: string;
  args?: readonly string[] | undefined;
  env?: Readonly<Record<string, string>> | undefined;
  cwd?: string | undefined;
  requiredTools?: readonly string[] | undefined;
  elicitation?: CompiledElicitationPolicy | undefined;
}

export type CompiledMcpServer = CompiledHttpMcpServer | CompiledStdioMcpServer;

export type CompiledMcpServers = Readonly<Record<string, CompiledMcpServer>>;

/**
 * Servers as a continuation fingerprint sees them.
 *
 * Who may click a confirmation is not part of the agent. Leaving it in the
 * fingerprint would drop the thread whenever that list changes.
 *
 * @param servers - Servers compiled onto the step
 * @returns The same servers without the confirmation policy
 */
export function mcpServersForContinuation(servers: CompiledMcpServers): CompiledMcpServers {
  const next: Record<string, CompiledMcpServer> = {};
  for (const [name, server] of Object.entries(servers)) {
    if (server.elicitation === undefined) {
      next[name] = server;
      continue;
    }
    const { elicitation: _elicitation, ...rest } = server;
    next[name] = rest;
  }
  return next;
}

const CompiledElicitationPolicySchema = z
  .object({
    approvers: z.array(z.string().min(1)).optional(),
    timeoutSeconds: z.number().int().positive().optional(),
  })
  .strict();

const CompiledHttpMcpServerSchema = z
  .object({
    url: z.string().min(1),
    headers: z.record(z.string().min(1), z.string().min(1)).optional(),
    requiredTools: z.array(z.string().min(1)).optional(),
    elicitation: CompiledElicitationPolicySchema.optional(),
  })
  .strict();

const CompiledStdioMcpServerSchema = z
  .object({
    command: z.string().min(1),
    args: z.array(z.string().min(1)).optional(),
    env: z.record(z.string().min(1), z.string()).optional(),
    cwd: z.string().min(1).optional(),
    requiredTools: z.array(z.string().min(1)).optional(),
    elicitation: CompiledElicitationPolicySchema.optional(),
  })
  .strict();

export const CompiledMcpServersSchema = z
  .record(z.string().min(1), z.union([CompiledHttpMcpServerSchema, CompiledStdioMcpServerSchema]))
  .superRefine((servers, context) => {
    for (const [name, server] of Object.entries(servers)) {
      refineServerName(name, context);
      if ("url" in server) refineUrl(name, server.url, context);
    }
  });

/**
 * Copies declared servers into the compiled step shape.
 *
 * Header and env templates stay unresolved until the agent session is created.
 * Approver entries that reference `values` are expanded now, because those
 * names are fixed when the trigger is compiled. Plugin membership is resolved
 * later, when someone clicks.
 *
 * @param servers - Servers from the trigger document or the authored step
 * @param values - Compiled trigger values used by approver entries
 * @returns The compiled servers
 */
export function compileMcpServers(
  servers: z.infer<typeof DeclaredMcpServersSchema>,
  values: Readonly<Record<string, Expression>> = {},
): CompiledMcpServers {
  const compiled: Record<string, CompiledMcpServer> = {};
  for (const [name, server] of Object.entries(servers)) compiled[name] = compileOne(server, values);
  return compiled;
}

export type McpPreflightKind =
  | "unreachable"
  | "missing_tools"
  | "unset_env"
  | "header"
  | "unsupported";

export interface McpPreflightFailure {
  error: "mcp_preflight";
  server: string;
  kind: McpPreflightKind;
  missingTools?: readonly string[];
  name?: string;
}

/**
 * Encodes a preflight failure so the conversation can show a catalog sentence.
 *
 * The text names the server and, when tools are missing, those tools. It never
 * includes a header or environment value.
 *
 * @param failure - Server, kind, and the public details
 * @returns The reason stored on the execution
 */
export function mcpPreflightReason(failure: {
  server: string;
  kind: McpPreflightKind;
  missingTools?: readonly string[];
  name?: string;
}): string {
  return JSON.stringify({
    error: "mcp_preflight",
    server: failure.server,
    kind: failure.kind,
    ...(failure.missingTools === undefined || failure.missingTools.length === 0
      ? {}
      : { missingTools: [...failure.missingTools] }),
    ...(failure.name === undefined ? {} : { name: failure.name }),
  });
}

/**
 * Reads a preflight reason written by {@link mcpPreflightReason}.
 *
 * Any other string, including a reason this module did not write, returns
 * undefined so the caller can use its ordinary notice.
 *
 * @param reason - Failure reason recorded on the run
 * @returns The decoded failure, or undefined when the reason is something else
 */
export function readMcpPreflightReason(reason: string): McpPreflightFailure | undefined {
  try {
    const parsed: unknown = JSON.parse(reason);
    if (!isRecord(parsed) || parsed["error"] !== "mcp_preflight") return undefined;
    const server = parsed["server"];
    const kind = parsed["kind"];
    if (typeof server !== "string" || server.length === 0) return undefined;
    if (!isPreflightKind(kind)) return undefined;
    const missing = parsed["missingTools"];
    const name = parsed["name"];
    return {
      error: "mcp_preflight",
      server,
      kind,
      ...(Array.isArray(missing) && missing.every((tool) => typeof tool === "string")
        ? { missingTools: missing }
        : {}),
      ...(typeof name === "string" ? { name } : {}),
    };
  } catch {
    return undefined;
  }
}

function compileOne(
  server: z.infer<typeof DeclaredMcpServerSchema>,
  values: Readonly<Record<string, Expression>>,
): CompiledMcpServer {
  const required =
    server.required_tools === undefined ? {} : { requiredTools: [...server.required_tools] };
  const elicitation =
    server.elicitation === undefined
      ? {}
      : {
          elicitation: {
            ...(server.elicitation.approvers === undefined
              ? {}
              : { approvers: expandApproverSource(server.elicitation.approvers, values) }),
            ...(server.elicitation.timeout_seconds === undefined
              ? {}
              : { timeoutSeconds: server.elicitation.timeout_seconds }),
          },
        };
  if (server.url !== undefined) {
    return {
      url: server.url,
      ...(server.headers === undefined ? {} : { headers: { ...server.headers } }),
      ...required,
      ...elicitation,
    };
  }
  if (server.command === undefined) throw new Error("mcp server needs url or command");
  return {
    command: server.command,
    ...(server.args === undefined ? {} : { args: [...server.args] }),
    ...(server.env === undefined ? {} : { env: { ...server.env } }),
    ...(server.cwd === undefined ? {} : { cwd: server.cwd }),
    ...required,
    ...elicitation,
  };
}

function refineDeclaredServer(
  name: string,
  server: z.infer<typeof DeclaredMcpServerSchema>,
  context: z.RefinementCtx,
): void {
  refineServerName(name, context);
  const http = server.url !== undefined;
  const stdio = server.command !== undefined;
  if (http === stdio) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: [name],
      message: "set url or command, not both",
    });
    return;
  }
  if (http) refineHttpFields(name, server, context);
  else refineStdioFields(name, server, context);
}

function refineHttpFields(
  name: string,
  server: z.infer<typeof DeclaredMcpServerSchema>,
  context: z.RefinementCtx,
): void {
  if (server.args !== undefined || server.env !== undefined || server.cwd !== undefined) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: [name],
      message: "args, env, and cwd belong to a command server",
    });
  }
  if (server.url !== undefined) refineUrl(name, server.url, context);
}

function refineStdioFields(
  name: string,
  server: z.infer<typeof DeclaredMcpServerSchema>,
  context: z.RefinementCtx,
): void {
  if (server.headers !== undefined) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: [name],
      message: "headers belong to a url server",
    });
  }
}

function refineServerName(name: string, context: z.RefinementCtx): void {
  if (name.toLowerCase() === "hub") {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: [name],
      message: "server name hub is reserved",
    });
  } else if (!SERVER_NAME.test(name)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: [name],
      message: "server name must use letters, numbers, dots, underscores, or hyphens",
    });
  }
}

function refineUrl(name: string, url: string, context: z.RefinementCtx): void {
  let parsed: URL | undefined;
  try {
    parsed = new URL(url);
  } catch {
    parsed = undefined;
  }
  if (parsed === undefined || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: [name, "url"],
      message: "url must be an absolute http or https URL",
    });
    return;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: [name, "url"],
      message: "url must not include credentials",
    });
  }
}

function isPreflightKind(value: unknown): value is McpPreflightKind {
  return (
    value === "unreachable" ||
    value === "missing_tools" ||
    value === "unset_env" ||
    value === "header" ||
    value === "unsupported"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
