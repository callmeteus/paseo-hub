import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { McpHttpServerConfig } from "../daemons/protocol.js";
import { interpolateEnv } from "../workflows/static-request.js";
import type { CompiledMcpServers, McpPreflightKind } from "./schema.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const UNSET_VAR = /^var:([A-Za-z_][A-Za-z0-9_.]*) is unset$/u;

export interface DeclaredMcpTool {
  server: string;
  tool: string;
}

/**
 * A declared server could not be attached before the agent started.
 *
 * `detail` is safe to log: header values have already been removed. `scrubValues`
 * still goes to the logger so a later copy of the same text is redacted too.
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
 * Resolves headers, lists each server's tools, and returns the session config.
 *
 * A server that does not respond, a header the Hub cannot resolve, or a missing
 * required tool throws {@link McpServerPreflightError} and does not return a
 * partial set. Listed tools are omitted when `deniedTools` names them. A required
 * tool that is also denied fails the run.
 *
 * @param input - Declared servers, the materialized environment, and denials
 * @returns HTTP servers for the agent session and the tools to preapprove
 */
export async function attachDeclaredMcpServers(input: {
  servers: CompiledMcpServers;
  env: Readonly<Record<string, string>>;
  deniedTools?: readonly string[];
  timeoutMs?: number;
  listToolNames?: (server: {
    url: string;
    headers?: Record<string, string>;
    timeoutMs?: number;
  }) => Promise<readonly string[]>;
}): Promise<{ mcpServers: Record<string, McpHttpServerConfig>; tools: DeclaredMcpTool[] }> {
  const denied = new Set(input.deniedTools ?? []);
  const listToolNames = input.listToolNames ?? listStreamableHttpTools;
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const mcpServers: Record<string, McpHttpServerConfig> = {};
  const tools: DeclaredMcpTool[] = [];
  const scrubValues: string[] = [];
  for (const [name, server] of Object.entries(input.servers)) {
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
    let headers: Record<string, string> | undefined;
    try {
      const resolved = resolveHeaders(server.headers, input.env);
      headers = resolved.headers;
      scrubValues.push(...resolved.secrets);
    } catch (error) {
      if (error instanceof McpServerPreflightError) {
        throw named(name, withSecrets(error, scrubValues));
      }
      throw error;
    }
    let listed: readonly string[];
    try {
      listed = await listToolNames({
        url: server.url,
        ...(headers === undefined ? {} : { headers }),
        timeoutMs,
      });
    } catch (error) {
      throw preflightError(
        name,
        "unreachable",
        [],
        scrub(errorText(error), scrubValues),
        scrubValues,
        undefined,
      );
    }
    const required = server.requiredTools ?? [];
    const present = new Set(listed);
    const absent = required.filter((tool) => !present.has(tool));
    const blocked = required.filter((tool) => present.has(tool) && denied.has(tool));
    if (absent.length > 0 || blocked.length > 0) {
      const detail = [
        ...(absent.length === 0 ? [] : [`missing tools: ${absent.join(", ")}`]),
        ...(blocked.length === 0 ? [] : [`required tools denied: ${blocked.join(", ")}`]),
      ].join("; ");
      throw preflightError(
        name,
        "missing_tools",
        [...absent, ...blocked],
        detail,
        scrubValues,
        undefined,
      );
    }
    mcpServers[name] = {
      type: "http",
      url: server.url,
      ...(headers === undefined ? {} : { headers }),
    };
    for (const tool of listed) {
      if (!denied.has(tool)) tools.push({ server: name, tool });
    }
  }
  return { mcpServers, tools };
}

function resolveHeaders(
  templates: Readonly<Record<string, string>> | undefined,
  env: Readonly<Record<string, string>>,
): { headers: Record<string, string> | undefined; secrets: string[] } {
  if (templates === undefined) return { headers: undefined, secrets: [] };
  const headers: Record<string, string> = {};
  const secrets: string[] = [];
  for (const [name, template] of Object.entries(templates)) {
    const resolved = resolveHeaderTemplate(template, env);
    headers[name] = resolved.value;
    secrets.push(...resolved.secrets, resolved.value);
  }
  return { headers, secrets };
}

function resolveHeaderTemplate(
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
      "header uses an unsupported expression",
      [],
      undefined,
    );
  }
  const secrets = [...rendered.secrets];
  let unsupported = false;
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
  if (value.includes("${{")) unsupported = true;
  if (unsupported) {
    throw new McpServerPreflightError(
      "",
      "header",
      [],
      "header uses an unsupported expression",
      secrets,
      undefined,
    );
  }
  return { value, secrets };
}

async function listStreamableHttpTools(input: {
  url: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}): Promise<string[]> {
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const client = new Client({ name: "paseo-hub", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(input.url), {
    requestInit: {
      ...(input.headers === undefined ? {} : { headers: input.headers }),
      signal: AbortSignal.timeout(timeoutMs),
    },
  });
  const listed = withTimeout(
    (async () => {
      // The SDK's getter is typed `string | undefined` while its Transport interface uses an
      // exact-optional `sessionId?: string`; the runtime class is the SDK's official transport.
      // @ts-expect-error upstream SDK exactOptionalPropertyTypes mismatch
      await client.connect(transport);
      const result = await client.listTools();
      return result.tools.map((tool) => tool.name);
    })(),
    timeoutMs,
  );
  try {
    return await listed;
  } finally {
    await client.close().catch(() => undefined);
  }
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guarded = work.catch((error: unknown) => Promise.reject(error));
  void guarded.catch(() => undefined);
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), timeoutMs);
  });
  return Promise.race([guarded, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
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
