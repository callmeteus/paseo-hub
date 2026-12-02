import { McpDaemonListError, type McpServerConfig } from "../daemons/protocol.js";
import { interpolateEnv } from "../workflows/static-request.js";
import type { CompiledMcpServer, CompiledMcpServers, McpPreflightKind } from "./schema.js";

const UNSET_VAR = /^var:([A-Za-z_][A-Za-z0-9_.]*) is unset$/u;

export interface DeclaredMcpTool {
  server: string;
  tool: string;
}

/**
 * A declared server could not be attached before the agent started.
 *
 * `detail` is safe to log: header and environment values have already been
 * removed. `scrubValues` still goes to the logger so a later copy of the same
 * text is redacted too.
 */
export class McpServerPreflightError extends Error {
  readonly envName: string | undefined;

  constructor(
    readonly server: string,
    readonly kind: McpPreflightKind,
    readonly missingTools: readonly string[],
    readonly detail: string,
    readonly scrubValues: readonly string[],
    envName: string | undefined,
  ) {
    super("mcp server preflight failed");
    this.name = "McpServerPreflightError";
    this.envName = envName;
  }
}

/**
 * Resolves templates, asks the daemon to list each server's tools, and returns
 * the session config.
 *
 * A server that does not respond, a value the Hub cannot resolve, or a missing
 * required tool throws {@link McpServerPreflightError} and does not return a
 * partial set. Listed tools are omitted when `deniedTools` names them. A required
 * tool that is also denied fails the run. The Hub does not start the process
 * or open the URL itself: `listTools` is the daemon.
 *
 * @param input - Declared servers, the materialized environment, and denials
 * @returns Servers for the agent session and the tools to preapprove
 */
export async function attachDeclaredMcpServers(input: {
  servers: CompiledMcpServers;
  env: Readonly<Record<string, string>>;
  cwd: string;
  deniedTools?: readonly string[];
  listTools: (
    servers: Readonly<Record<string, McpServerConfig>>,
    cwd: string,
  ) => Promise<Readonly<Record<string, readonly string[]>>>;
}): Promise<{ mcpServers: Record<string, McpServerConfig>; tools: DeclaredMcpTool[] }> {
  const denied = new Set(input.deniedTools ?? []);
  const scrubValues: string[] = [];
  const wire = resolveServers(input.servers, input.env, scrubValues);
  let listed: Readonly<Record<string, readonly string[]>>;
  try {
    listed = await input.listTools(wire, input.cwd);
  } catch (error) {
    if (error instanceof McpServerPreflightError) throw withSecrets(error, scrubValues);
    throw listFailure(error, wire, scrubValues);
  }
  return applyToolList(input.servers, wire, listed, denied, scrubValues);
}

function resolveServers(
  servers: CompiledMcpServers,
  env: Readonly<Record<string, string>>,
  scrubValues: string[],
): Record<string, McpServerConfig> {
  const wire: Record<string, McpServerConfig> = {};
  for (const [name, server] of Object.entries(servers)) {
    if (name.toLowerCase() === "hub") {
      throw preflightError(
        name,
        "unreachable",
        [],
        "server name hub is reserved",
        scrubValues,
        undefined,
      );
    }
    try {
      wire[name] = resolveServer(server, env, scrubValues);
    } catch (error) {
      if (error instanceof McpServerPreflightError)
        throw named(name, withSecrets(error, scrubValues));
      throw error;
    }
  }
  return wire;
}

function resolveServer(
  server: CompiledMcpServer,
  env: Readonly<Record<string, string>>,
  scrubValues: string[],
): McpServerConfig {
  if ("url" in server) {
    const headers = resolveTemplates(server.headers, env, scrubValues);
    return {
      type: "http",
      url: server.url,
      ...(headers === undefined ? {} : { headers }),
    };
  }
  const values = resolveTemplates(server.env, env, scrubValues);
  return {
    type: "stdio",
    command: server.command,
    ...(server.args === undefined ? {} : { args: [...server.args] }),
    ...(values === undefined ? {} : { env: values }),
    ...(server.cwd === undefined ? {} : { cwd: server.cwd }),
  };
}

function applyToolList(
  compiled: CompiledMcpServers,
  wire: Readonly<Record<string, McpServerConfig>>,
  listed: Readonly<Record<string, readonly string[]>>,
  denied: ReadonlySet<string>,
  scrubValues: readonly string[],
): { mcpServers: Record<string, McpServerConfig>; tools: DeclaredMcpTool[] } {
  const tools: DeclaredMcpTool[] = [];
  for (const [name, server] of Object.entries(compiled)) {
    const names = listed[name];
    if (names === undefined) {
      throw preflightError(name, "unreachable", [], "tool list missing", scrubValues, undefined);
    }
    const required = server.requiredTools ?? [];
    const present = new Set(names);
    const absent = required.filter((tool) => !present.has(tool));
    const blocked = required.filter((tool) => present.has(tool) && denied.has(tool));
    if (absent.length > 0 || blocked.length > 0) {
      throw preflightError(
        name,
        "missing_tools",
        [...absent, ...blocked],
        missingDetail(absent, blocked),
        scrubValues,
        undefined,
      );
    }
    for (const tool of names) {
      if (!denied.has(tool)) tools.push({ server: name, tool });
    }
  }
  return { mcpServers: { ...wire }, tools };
}

function missingDetail(absent: readonly string[], blocked: readonly string[]): string {
  return [
    ...(absent.length === 0 ? [] : [`missing tools: ${absent.join(", ")}`]),
    ...(blocked.length === 0 ? [] : [`required tools denied: ${blocked.join(", ")}`]),
  ].join("; ");
}

function resolveTemplates(
  templates: Readonly<Record<string, string>> | undefined,
  env: Readonly<Record<string, string>>,
  scrubValues: string[],
): Record<string, string> | undefined {
  if (templates === undefined) return undefined;
  const resolved: Record<string, string> = {};
  for (const [name, template] of Object.entries(templates)) {
    const value = resolveTemplate(template, env);
    resolved[name] = value.value;
    scrubValues.push(...value.secrets, value.value);
  }
  return resolved;
}

function resolveTemplate(
  template: string,
  env: Readonly<Record<string, string>>,
): { value: string; secrets: string[] } {
  let rendered: { text: string; secrets: readonly string[] };
  try {
    rendered = interpolateEnv(template, env);
  } catch (error) {
    const unset = error instanceof Error ? UNSET_VAR.exec(error.message) : null;
    if (unset?.[1] !== undefined) {
      throw new McpServerPreflightError(
        "",
        "unset_env",
        [],
        `env ${unset[1]} is unset`,
        [],
        unset[1],
      );
    }
    throw new McpServerPreflightError(
      "",
      "header",
      [],
      "value uses an unsupported expression",
      [],
      undefined,
    );
  }
  const secrets = [...rendered.secrets];
  const value = rendered.text.replace(
    /\$\{\{\s*env\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/gu,
    (_match, name: string) => {
      const resolved = env[name];
      if (resolved === undefined || resolved.length === 0) {
        throw new McpServerPreflightError(
          "",
          "unset_env",
          [],
          `env ${name} is unset`,
          secrets,
          name,
        );
      }
      secrets.push(resolved);
      return resolved;
    },
  );
  if (value.includes("${{")) {
    throw new McpServerPreflightError(
      "",
      "header",
      [],
      "value uses an unsupported expression",
      secrets,
      undefined,
    );
  }
  return { value, secrets };
}

function listFailure(
  error: unknown,
  wire: Readonly<Record<string, McpServerConfig>>,
  scrubValues: readonly string[],
): McpServerPreflightError {
  if (error instanceof McpDaemonListError) {
    return preflightError(error.server, "unreachable", [], error.message, scrubValues, undefined);
  }
  const server = Object.keys(wire)[0] ?? "mcp";
  return preflightError(server, "unreachable", [], errorText(error), scrubValues, undefined);
}

function preflightError(
  server: string,
  kind: McpPreflightKind,
  missingTools: readonly string[],
  detail: string,
  scrubValues: readonly string[],
  envName: string | undefined,
): McpServerPreflightError {
  return new McpServerPreflightError(
    server,
    kind,
    missingTools,
    scrub(detail, scrubValues),
    uniqueSecrets(scrubValues),
    envName,
  );
}

function named(server: string, error: McpServerPreflightError): McpServerPreflightError {
  return new McpServerPreflightError(
    server,
    error.kind,
    error.missingTools,
    error.detail,
    error.scrubValues,
    error.envName,
  );
}

function withSecrets(
  error: McpServerPreflightError,
  scrubValues: readonly string[],
): McpServerPreflightError {
  return preflightError(
    error.server,
    error.kind,
    error.missingTools,
    error.detail,
    [...scrubValues, ...error.scrubValues],
    error.envName,
  );
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message.slice(0, 300);
  return "request failed";
}

function scrub(text: string, secrets: readonly string[]): string {
  let safe = text;
  for (const secret of uniqueSecrets(secrets).sort((left, right) => right.length - left.length)) {
    safe = safe.split(secret).join("[redacted]");
  }
  return safe;
}

function uniqueSecrets(secrets: readonly string[]): string[] {
  return [...new Set(secrets.filter((secret) => secret.length > 0))];
}
