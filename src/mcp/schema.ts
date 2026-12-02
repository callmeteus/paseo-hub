import { z } from "zod";

/**
 * Streamable HTTP MCP servers declared on a trigger run or a flow agent.
 *
 * `hub` is reserved for the Hub's own server. Header values are templates:
 * `${{ env.NAME }}` and `${var:NAME}` are read from the execution environment
 * when the agent session is created. The resolved values are not stored on the
 * trigger. See docs/trigger-mcp-servers.md.
 */
const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

const DeclaredMcpServerSchema = z
  .object({
    url: z.string().min(1),
    headers: z.record(z.string().min(1), z.string().min(1)).optional(),
    required_tools: z.array(z.string().min(1)).optional(),
  })
  .strict();

export const DeclaredMcpServersSchema = z
  .record(z.string().min(1), DeclaredMcpServerSchema)
  .superRefine((servers, context) => {
    for (const [name, server] of Object.entries(servers))
      refineMcpServer(name, server.url, context);
  });

export interface CompiledMcpServer {
  url: string;
  headers?: Readonly<Record<string, string>> | undefined;
  requiredTools?: readonly string[] | undefined;
}

export type CompiledMcpServers = Readonly<Record<string, CompiledMcpServer>>;

const CompiledMcpServerSchema = z
  .object({
    url: z.string().min(1),
    headers: z.record(z.string().min(1), z.string().min(1)).optional(),
    requiredTools: z.array(z.string().min(1)).optional(),
  })
  .strict();

export const CompiledMcpServersSchema = z
  .record(z.string().min(1), CompiledMcpServerSchema)
  .superRefine((servers, context) => {
    for (const [name, server] of Object.entries(servers))
      refineMcpServer(name, server.url, context);
  });

/**
 * Copies declared servers into the compiled step shape.
 *
 * Header templates are copied unchanged. Resolution happens when the agent
 * session is created, not while the trigger is compiled.
 *
 * @param servers - Servers from the trigger document or the authored step
 * @returns The compiled servers
 */
export function compileMcpServers(
  servers: z.infer<typeof DeclaredMcpServersSchema>,
): CompiledMcpServers {
  const compiled: Record<string, CompiledMcpServer> = {};
  for (const [name, server] of Object.entries(servers)) {
    compiled[name] = {
      url: server.url,
      ...(server.headers === undefined ? {} : { headers: { ...server.headers } }),
      ...(server.required_tools === undefined ? {} : { requiredTools: [...server.required_tools] }),
    };
  }
  return compiled;
}

export type McpPreflightKind = "unreachable" | "missing_tools" | "unset_env" | "header";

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
 * includes a header value.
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

function refineMcpServer(name: string, url: string, context: z.RefinementCtx): void {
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
    value === "header"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
