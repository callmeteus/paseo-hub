import type { ErrorObject } from "ajv";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  deriveAgentExecutionCompletionToken,
  verifyAgentExecutionCompletionToken,
} from "../agent-executions/completion-token.js";
import type { AgentExecutionRecord, Database } from "../db/types.js";
import type { GitHubTokenRenewal as ExecutionGitHubTokenRenewal } from "../execution-authority/index.js";
import { registerResponseLifecycle } from "../http/response-lifecycle.js";
import { reportFailure, withReference } from "../failures/index.js";
import {
  FindingInputError,
  findingQuery,
  formatFindings,
  parseFinding,
} from "../automation-sync/findings.js";
import { compileJsonSchema, formatJsonSchemaErrors } from "../workflows/json-schema.js";
import {
  executionToolDefinitions,
  clearHardDeadlineToolName,
  finishExecutionToolName,
  finalReplyToolName,
  loadInstructionToolName,
  memorySaveToolName,
  memorySearchToolName,
  feedbackSearchToolName,
  type MaterializedOutputCapability,
  type OutputExecutorRegistry,
  type OutputToolSchema,
} from "./outputs.js";
import { ExpressionEvaluationError, ExpressionSyntaxError } from "../workflows/expression.js";
import {
  PromptInstructionError,
  readPromptInstruction,
  renderLoadedInstruction,
} from "../workflows/prompt-instructions.js";
import { SlackAgentSurfaceError } from "../triggers/slack/agent-surface.js";
import { SlackThreadGoneError } from "../triggers/slack/client.js";
import { SlackOutboundTextError } from "../triggers/slack/outbound.js";
import { SlackReadMessagesError } from "../triggers/slack/read-messages.js";
import { SlackPostRefusal } from "../triggers/slack/post.js";
import { GuardrailRefusal } from "../workflows/guardrails.js";
import { message } from "../i18n/messages.js";

type JsonSchema = OutputToolSchema;

export interface ExecutionCapabilityServer {
  handleSession(request: Request, sessionId: string): Promise<Response>;
  handle(request: Request, executionId: string): Promise<Response>;
  /**
   * Runs one output tool by its declared type, not by tool name.
   *
   * A background process the run started (a follow script, a watcher) can call this
   * with the execution-scoped bearer token instead of waking the model. The same
   * allowlist, schema, argument limits and denial rules as the tool call apply, so a
   * process can never reach an output the run could not.
   */
  handleOutput(request: Request, executionId: string, type: string): Promise<Response>;
  /**
   * Returns a current GitHub token for a running execution whose step set `github.renew`.
   *
   * The agent environment is fixed at spawn, so the Git credential helper pulls renewed
   * tokens here with the same execution-scoped bearer token as the output door. The
   * response carries the token; never log it.
   */
  handleGitHubToken(request: Request, executionId: string): Promise<Response>;
}

interface ExecutionCapabilityOptions {
  completionTokenSecret?: string;
  database: Database;
  outputs: OutputExecutorRegistry;
  completeExecution(input: {
    executionId: string;
    token: string;
    output?: unknown;
  }): Promise<AgentExecutionRecord>;
  /** Generic pre-reply check supplied by the provider that owns the thread. */
  checkReplyGuard?(input: { execution: AgentExecutionRecord }): Promise<{ matched: boolean }>;
  now?: () => Date;
  /** Re-arms the in-process timer after the hard deadline row is cleared. */
  onHardDeadlineCleared?: (execution: AgentExecutionRecord) => void;
  /** Absent when the Hub has no execution authority; the door then answers 503. */
  renewGitHubToken?: (executionId: string) => Promise<ExecutionGitHubTokenRenewal>;
}

export function createExecutionCapabilityServer(
  options: ExecutionCapabilityOptions,
): ExecutionCapabilityServer {
  return {
    async handleSession(request, sessionId) {
      const token = readBearerToken(request.headers.get("authorization") ?? undefined);
      const session = z.uuid().safeParse(sessionId).success
        ? await options.database.findAgentSession(sessionId)
        : undefined;
      if (
        !session ||
        !token ||
        !options.completionTokenSecret ||
        !verifyAgentExecutionCompletionToken(token, session.capabilityTokenHash)
      ) {
        const { createHash } = await import("node:crypto");
        const expected = deriveAgentExecutionCompletionToken(
          options.completionTokenSecret ?? "",
          `session:${sessionId}`,
        );
        reportFailure(new Error("hub_mcp_auth_debug"), {
          operation: "hub_mcp_auth_debug",
          component: "execution_capabilities",
          path: JSON.stringify({
            sessionId,
            hasToken: !!token,
            hasSecret: !!options.completionTokenSecret,
            savedHash: (session?.capabilityTokenHash ?? "").slice(0, 12),
            expectedHash: createHash("sha256").update(expected).digest("base64url").slice(0, 12),
            receivedHash: createHash("sha256")
              .update(token ?? "")
              .digest("base64url")
              .slice(0, 12),
          }),
        });
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      const server = new Server(
        { name: "paseo-hub-session", version: "1.0.0" },
        { capabilities: { tools: {} } },
      );
      server.setRequestHandler(ListToolsRequestSchema, () => ({
        tools: session.tools.map((tool) => ({
          ...tool,
          inputSchema: {
            ...tool.inputSchema,
            properties: {
              ...tool.inputSchema.properties,
              executionId: {
                type: "string",
                description: "Execution ID supplied with the request prompt.",
              },
            },
            required: [...(tool.inputSchema.required ?? []), "executionId"],
          },
        })),
      }));
      server.setRequestHandler(CallToolRequestSchema, async (call) => {
        const { executionId, ...args } = call.params.arguments ?? {};
        if (typeof executionId !== "string" || !z.uuid().safeParse(executionId).success)
          return toolFailure("A valid executionId is required");
        const execution = await options.database.findAgentExecutionById(executionId);
        if (
          !execution ||
          execution.agentSessionId !== session.id ||
          (execution.status !== "spawning" && execution.status !== "running")
        ) {
          return toolFailure("Execution is not live in this agent session");
        }
        const outputs = options.outputs.materialize(
          execution.launchIntent?.allowOutputs ?? [],
          execution.outputContext,
        );
        return callExecutionTool(
          options,
          execution,
          deriveAgentExecutionCompletionToken(options.completionTokenSecret!, execution.id),
          outputs,
          call.params.name,
          args,
        );
      });
      return serveMcp(request, sessionId, server);
    },
    async handle(request, executionId) {
      const token = readBearerToken(request.headers.get("authorization") ?? undefined);
      const execution = await authenticateExecution(options.database, executionId, token);
      if (execution === undefined) return Response.json({ error: "unauthorized" }, { status: 401 });
      if (execution.status !== "spawning" && execution.status !== "running") {
        return Response.json({ error: "execution_not_live" }, { status: 409 });
      }
      let materializedOutputs: readonly MaterializedOutputCapability[];
      try {
        materializedOutputs = options.outputs.materialize(
          execution.launchIntent?.allowOutputs ?? [],
          execution.outputContext,
        );
      } catch (error) {
        const failure = reportFailure(error, {
          operation: "execution_capability.materialize_outputs",
          component: "execution_capabilities",
          executionId,
        });
        return Response.json(
          {
            error: "required_output_capability_unavailable",
            message: withReference(outputCapabilityMessage(error), failure.requestId),
          },
          { status: 409 },
        );
      }

      const server = createMcpServer(options, execution, token!, materializedOutputs);
      return serveMcp(request, executionId, server);
    },
    async handleOutput(request, executionId, type) {
      const token = readBearerToken(request.headers.get("authorization") ?? undefined);
      const execution = await authenticateExecution(options.database, executionId, token);
      if (execution === undefined) return Response.json({ error: "unauthorized" }, { status: 401 });
      if (execution.status !== "spawning" && execution.status !== "running") {
        return Response.json({ error: "execution_not_live" }, { status: 409 });
      }
      let materializedOutputs: readonly MaterializedOutputCapability[];
      try {
        materializedOutputs = options.outputs.materialize(
          execution.launchIntent?.allowOutputs ?? [],
          execution.outputContext,
        );
      } catch (error) {
        const failure = reportFailure(error, {
          operation: "execution_capability.materialize_outputs",
          component: "execution_capabilities",
          executionId,
        });
        return Response.json(
          {
            error: "required_output_capability_unavailable",
            message: withReference(outputCapabilityMessage(error), failure.requestId),
          },
          { status: 409 },
        );
      }
      const allowed = materializedOutputs.find((item) => item.declaration.type === type);
      if (allowed === undefined) {
        return Response.json(
          {
            error: "output_not_allowed",
            message: `Output ${type} is not available to this execution.`,
          },
          { status: 409 },
        );
      }
      let parsed: unknown;
      try {
        parsed = await request.json();
      } catch {
        return Response.json({ error: "invalid_json" }, { status: 400 });
      }
      if (!isArgumentRecord(parsed)) {
        return Response.json({ error: "invalid_args" }, { status: 400 });
      }
      let result: Awaited<ReturnType<typeof callExecutionTool>>;
      try {
        result = await callExecutionTool(
          options,
          execution,
          token!,
          materializedOutputs,
          allowed.capability.tool.name,
          parsed,
        );
      } catch (error) {
        if (error instanceof SlackAgentSurfaceError) {
          return Response.json(
            { error: "output_rejected", message: error.message },
            { status: 409 },
          );
        }
        reportFailure(error, {
          operation: "execution_capability.output",
          component: "execution_capabilities",
          executionId,
        });
        return Response.json({ error: "output_failed" }, { status: 500 });
      }
      if (isToolFailure(result)) {
        return Response.json({ ok: false, error: toolResultText(result) }, { status: 400 });
      }
      return Response.json({ ok: true }, { status: 202 });
    },
    async handleGitHubToken(request, executionId) {
      const token = readBearerToken(request.headers.get("authorization") ?? undefined);
      const execution = await authenticateExecution(options.database, executionId, token);
      if (execution === undefined) return Response.json({ error: "unauthorized" }, { status: 401 });
      if (execution.status !== "spawning" && execution.status !== "running") {
        return Response.json({ error: "execution_not_live" }, { status: 409 });
      }
      if (options.renewGitHubToken === undefined) {
        return Response.json({ error: "github_authority_unavailable" }, { status: 503 });
      }
      let renewal: ExecutionGitHubTokenRenewal;
      try {
        renewal = await options.renewGitHubToken(execution.id);
      } catch (error) {
        const failure = reportFailure(error, {
          operation: "execution_capability.github_token",
          component: "execution_capabilities",
          executionId,
        });
        return Response.json(
          { error: "github_token_unavailable", reference: failure.requestId },
          { status: 502 },
        );
      }
      if (renewal.status !== "issued") {
        const refusal = GITHUB_TOKEN_REFUSALS[renewal.status];
        return Response.json({ error: refusal.error }, { status: refusal.status });
      }
      if (wantsPlainText(request.headers.get("accept"))) {
        return new Response(renewal.token, {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
        });
      }
      return Response.json(
        { token: renewal.token, expiresAt: new Date(renewal.expiresAt).toISOString() },
        { headers: { "cache-control": "no-store" } },
      );
    },
  };
}

const GITHUB_TOKEN_REFUSALS: Record<
  Exclude<ExecutionGitHubTokenRenewal["status"], "issued">,
  { error: string; status: number }
> = {
  not_configured: { error: "github_authority_not_configured", status: 404 },
  renewal_disabled: { error: "github_renewal_disabled", status: 403 },
  execution_inactive: { error: "execution_not_live", status: 409 },
  unavailable: { error: "github_authority_unavailable", status: 503 },
};

/** The Git credential helper asks for the bare token so it needs no JSON parser. */
function wantsPlainText(accept: string | null): boolean {
  return (accept ?? "")
    .split(",")
    .some((item) => item.split(";")[0]?.trim().toLowerCase() === "text/plain");
}

function isArgumentRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isToolFailure(result: { content: readonly { type: string; text?: string }[] }): boolean {
  return "isError" in result && result.isError === true;
}

function toolResultText(result: { content: readonly { type: string; text?: string }[] }): string {
  return result.content
    .map((item) => (item.type === "text" ? (item.text ?? "") : ""))
    .join(" ")
    .trim();
}

async function serveMcp(request: Request, executionId: string, server: Server): Promise<Response> {
  const transport = new WebStandardStreamableHTTPServerTransport({
    // Omitting sessionIdGenerator is the SDK's stateless-mode setting.
    enableJsonResponse: true,
    enableDnsRebindingProtection: false,
  });
  let responseLifecycleRegistered = false;
  const closeMcp = async (): Promise<void> => {
    await closeCapabilityResource("mcp_server", executionId, () => server.close());
    await closeCapabilityResource("mcp_transport", executionId, () => transport.close());
  };
  try {
    await server.connect(transport);
    const response = await transport.handleRequest(request);
    responseLifecycleRegistered = true;
    return registerResponseLifecycle(response, {
      // HTTP finish only proves that Node flushed the MCP response. The
      // provider still has to acknowledge its subsequent turn before a
      // deferred Hub archive action can be reconciled.
      onFinish: closeMcp,
      onAbort: closeMcp,
    });
  } finally {
    if (!responseLifecycleRegistered) await closeMcp();
  }
}

function outputCapabilityMessage(error: unknown): string {
  if (error instanceof Error && error.name === "OutputCapabilityValidationError") {
    return error.message;
  }
  return "A required output capability is unavailable. Check the workflow output configuration.";
}

async function authenticateExecution(
  database: Database,
  executionId: string,
  token: string | undefined,
): Promise<AgentExecutionRecord | undefined> {
  if (!z.uuid().safeParse(executionId).success || token === undefined) return undefined;
  const execution = await database.findAgentExecutionById(executionId);
  if (
    execution === undefined ||
    execution.completionTokenHash === null ||
    !verifyAgentExecutionCompletionToken(token, execution.completionTokenHash)
  ) {
    return undefined;
  }
  return execution;
}

function createMcpServer(
  options: {
    database: Database;
    outputs: OutputExecutorRegistry;
    completeExecution(input: {
      executionId: string;
      token: string;
      output?: unknown;
    }): Promise<AgentExecutionRecord>;
    now?: () => Date;
  },
  execution: AgentExecutionRecord,
  token: string,
  materializedOutputs: readonly MaterializedOutputCapability[],
): Server {
  const server = new Server(
    { name: "paseo-hub-execution", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  const tools = executionToolDefinitions(
    execution.launchIntent?.outputSchema,
    materializedOutputs,
    hasInstructionCatalog(execution),
  );
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, (request) =>
    callExecutionTool(
      options,
      execution,
      token,
      materializedOutputs,
      request.params.name,
      request.params.arguments ?? {},
    ),
  );
  return server;
}

function checkArgsLimit(
  limits: Record<string, number> | undefined,
  args: Record<string, unknown>,
): string | undefined {
  for (const [key, maximum] of Object.entries(limits ?? {})) {
    const value = args[key];
    if (typeof value === "number" && value > maximum) {
      return `${key} exceeds the configured maximum of ${maximum}`;
    }
  }
  return undefined;
}

function executionLocale(execution: AgentExecutionRecord): string | undefined {
  const context: unknown = execution.outputContext;
  if (typeof context !== "object" || context === null) return undefined;
  const parsed = z.object({ locale: z.string().optional() }).safeParse(context);
  return parsed.success ? parsed.data.locale : undefined;
}

function finalReplyFailure(
  args: Record<string, unknown>,
  contract: { required: readonly string[]; stateEnum: readonly string[] },
  locale: string | undefined,
): string | undefined {
  const missing = contract.required.filter((field) => {
    const value = args[field];
    if (typeof value === "string") return value.trim().length === 0;
    if (Array.isArray(value)) return value.length === 0;
    return value === undefined || value === null;
  });
  if (missing.length > 0) {
    return message(locale, "contract.missingFields", { fields: missing.join(", ") });
  }
  if (!contract.stateEnum.includes(textOf(args["state"]))) {
    return message(locale, "contract.invalidState", { states: contract.stateEnum.join(", ") });
  }
  return undefined;
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(textOf).join(", ");
  return "";
}

function appendStateLine(
  args: Record<string, unknown>,
  locale: string | undefined,
): Record<string, unknown> {
  const stateLine = message(locale, "contract.stateLine", {
    state: textOf(args["state"]),
    links: textOf(args["pr_links"]),
    evidence: textOf(args["evidence"]),
  });
  return { ...args, content: `${textOf(args["content"])}\n\n${stateLine}` };
}

function prepareFinalReply(
  args: Record<string, unknown>,
  materializedOutputs: readonly MaterializedOutputCapability[],
  locale: string | undefined,
): { args?: Record<string, unknown>; failure?: string } {
  const contract = materializedOutputs.find((output) => output.capability.tool.name === "reply")
    ?.declaration.contract;
  if (contract === undefined) return { failure: "No final reply contract is configured" };
  const failure = finalReplyFailure(args, contract, locale);
  if (failure !== undefined) return { failure };
  return { args: appendStateLine(args, locale) };
}

async function applyReplyGuard(
  options: Pick<ExecutionCapabilityOptions, "checkReplyGuard" | "completeExecution">,
  execution: AgentExecutionRecord,
  token: string,
  toolName: string,
): Promise<string | undefined> {
  if (
    options.checkReplyGuard === undefined ||
    !(toolName === "reply" || toolName === "telegram_reply" || toolName === finalReplyToolName)
  )
    return undefined;
  const guard = await options.checkReplyGuard({ execution });
  if (!guard.matched) return undefined;
  await options.completeExecution({ executionId: execution.id, token });
  return message(executionLocale(execution), "reply.guard", {});
}

function resolveToolName(
  toolName: string,
  materializedOutputs: readonly MaterializedOutputCapability[],
): string {
  if (
    toolName === "reply" &&
    materializedOutputs.some((output) => output.capability.tool.name === "telegram_reply")
  )
    return "telegram_reply";
  return toolName;
}

async function callSpecialTool(
  options: Pick<
    ExecutionCapabilityOptions,
    | "database"
    | "outputs"
    | "completeExecution"
    | "now"
    | "onHardDeadlineCleared"
    | "checkReplyGuard"
  >,
  execution: AgentExecutionRecord,
  token: string,
  toolName: string,
  args: Record<string, unknown>,
  materializedOutputs: readonly MaterializedOutputCapability[],
): Promise<
  | { handled: true; result: ReturnType<typeof toolSuccess> | ReturnType<typeof toolFailure> }
  | { handled: false }
> {
  if (toolName === clearHardDeadlineToolName)
    return { handled: true, result: await clearHardDeadlineCall(options, execution) };
  if (toolName === memorySaveToolName)
    return { handled: true, result: await memorySaveCall(options, execution, args) };
  if (toolName === memorySearchToolName)
    return { handled: true, result: await memorySearchCall(options, execution, args) };
  if (toolName === feedbackSearchToolName)
    return { handled: true, result: await feedbackSearchCall(options, execution, args) };
  if (toolName === loadInstructionToolName)
    return { handled: true, result: await loadInstructionCall(execution, args) };
  if (toolName === finishExecutionToolName)
    return {
      handled: true,
      result: await finishExecutionCall(options, execution, token, args, materializedOutputs),
    };
  return { handled: false };
}

async function callExecutionTool(
  options: Pick<
    ExecutionCapabilityOptions,
    | "database"
    | "outputs"
    | "completeExecution"
    | "now"
    | "onHardDeadlineCleared"
    | "checkReplyGuard"
  >,
  execution: AgentExecutionRecord,
  token: string,
  materializedOutputs: readonly MaterializedOutputCapability[],
  toolName: string,
  args: Record<string, unknown>,
) {
  let resolvedToolName = resolveToolName(toolName, materializedOutputs);
  let effectiveArgs = args;
  if (toolName === finalReplyToolName) {
    const prepared = prepareFinalReply(args, materializedOutputs, executionLocale(execution));
    if (prepared.failure !== undefined) return toolFailure(prepared.failure);
    if (prepared.args === undefined) return toolFailure("Final reply could not be prepared");
    effectiveArgs = prepared.args;
    resolvedToolName = "reply";
  }
  const tool = executionToolDefinitions(
    execution.launchIntent?.outputSchema,
    materializedOutputs,
    hasInstructionCatalog(execution),
  ).find(
    (candidate) =>
      candidate.name === (toolName === finalReplyToolName ? finalReplyToolName : resolvedToolName),
  );
  if (!tool) return toolFailure(`Tool ${toolName} not found`);
  if (execution.launchIntent?.deniedTools?.includes(resolvedToolName) === true) {
    return toolFailure(`Tool ${resolvedToolName} is denied for this execution`);
  }
  const contract =
    toolName === finishExecutionToolName
      ? finishExecutionContract(tool.inputSchema)
      : jsonSchemaContract(tool.inputSchema);
  const validation = contract.validate(effectiveArgs);
  if (!validation.valid) return toolFailure(validation.message);
  const declaration = materializedOutputs.find(
    (item) => item.capability.tool.name === resolvedToolName,
  )?.declaration;
  const limitFailure = checkArgsLimit(declaration?.args_limit, effectiveArgs);
  if (limitFailure !== undefined) return toolFailure(limitFailure);
  const guardFailure = await applyReplyGuard(options, execution, token, toolName);
  if (guardFailure !== undefined) return toolFailure(guardFailure);
  const special = await callSpecialTool(
    options,
    execution,
    token,
    toolName,
    args,
    materializedOutputs,
  );
  if (special.handled) return special.result;
  const output = materializedOutputs.find((item) => item.capability.tool.name === resolvedToolName);
  return output === undefined
    ? toolFailure(`Tool ${toolName} not found`)
    : executeOutputCall(options, execution, toolName, output, effectiveArgs);
}

function hasInstructionCatalog(execution: AgentExecutionRecord): boolean {
  return (execution.launchIntent?.instructions?.length ?? 0) > 0;
}

async function clearHardDeadlineCall(
  options: Pick<ExecutionCapabilityOptions, "database" | "onHardDeadlineCleared">,
  execution: AgentExecutionRecord,
) {
  const cleared = await options.database.clearAgentExecutionHardDeadline(execution.id);
  if (cleared === undefined) return toolFailure("This execution is not live.");
  options.onHardDeadlineCleared?.(cleared);
  return toolSuccess("Hard time limit removed. The idle timeout still applies.");
}

async function memorySaveCall(
  options: Pick<ExecutionCapabilityOptions, "database">,
  execution: AgentExecutionRecord,
  args: Record<string, unknown>,
) {
  try {
    const finding = parseFinding(args);
    const saved = await options.database.insertOrganizationFinding({
      organizationId: execution.organizationId,
      ...finding,
    });
    return toolSuccess(`Saved finding ${saved.id}.`);
  } catch (error) {
    if (error instanceof FindingInputError) return toolFailure(error.message);
    const failure = reportFailure(error, {
      operation: "execution_capability.memory_save",
      component: "execution_capabilities",
      executionId: execution.id,
    });
    return toolFailure(withReference("The finding could not be saved.", failure.requestId));
  }
}

async function feedbackSearchCall(
  options: Pick<ExecutionCapabilityOptions, "database">,
  execution: AgentExecutionRecord,
  args: Record<string, unknown>,
) {
  try {
    const rows = await options.database.searchOrganizationResponseFeedback(
      execution.organizationId,
      findingQuery(args["query"]),
    );
    if (rows.length === 0) return toolSuccess("No feedback.");
    return toolSuccess(
      rows
        .map((row) =>
          [row.rating, row.comment ?? "", row.channelId, row.messageTs]
            .filter((part) => part.length > 0)
            .join(" "),
        )
        .join("\n"),
    );
  } catch (error) {
    const failure = reportFailure(error, {
      operation: "execution_capability.feedback_search",
      component: "execution_capabilities",
      executionId: execution.id,
    });
    return toolFailure(withReference("Feedback could not be searched.", failure.requestId));
  }
}

async function memorySearchCall(
  options: Pick<ExecutionCapabilityOptions, "database">,
  execution: AgentExecutionRecord,
  args: Record<string, unknown>,
) {
  try {
    const findings = await options.database.searchOrganizationFindings(
      execution.organizationId,
      findingQuery(args["query"]),
    );
    return toolSuccess(formatFindings(findings));
  } catch (error) {
    const failure = reportFailure(error, {
      operation: "execution_capability.memory_search",
      component: "execution_capabilities",
      executionId: execution.id,
    });
    return toolFailure(withReference("Findings could not be searched.", failure.requestId));
  }
}

async function loadInstructionCall(execution: AgentExecutionRecord, args: Record<string, unknown>) {
  const path = args["path"];
  if (typeof path !== "string") return toolFailure("Instruction path is required.");
  const intent = execution.launchIntent;
  const match = intent?.instructions?.find((item) => item.path === path);
  if (intent === null || match === undefined) {
    return toolFailure("Instruction path is not in this run's catalog.");
  }
  try {
    const content = await readPromptInstruction({
      cwd: intent.environment.cwd,
      path: match.path,
      root: match.root,
    });
    return toolSuccess(
      renderLoadedInstruction(content, intent.values, intent.prompt, execution.id),
    );
  } catch (error) {
    if (
      error instanceof PromptInstructionError ||
      error instanceof ExpressionSyntaxError ||
      error instanceof ExpressionEvaluationError
    ) {
      return toolFailure(error.message);
    }
    const failure = reportFailure(error, {
      operation: "execution_capability.load_instruction",
      component: "execution_capabilities",
      executionId: execution.id,
    });
    return toolFailure(withReference("Instruction file could not be read.", failure.requestId));
  }
}

async function finishExecutionCall(
  options: ExecutionCapabilityOptions,
  execution: AgentExecutionRecord,
  token: string,
  args: Record<string, unknown>,
  materializedOutputs: readonly MaterializedOutputCapability[],
) {
  try {
    const missingOutputs = missingRequiredOutputs(execution, materializedOutputs);
    if (missingOutputs.length > 0) {
      reportFailure(
        new Error("required execution outputs are missing"),
        {
          operation: "execution_capability.finish.required_outputs",
          component: "execution_capabilities",
          executionId: execution.id,
        },
        { kind: "validation" },
      );
      return toolFailure(requiredOutputsGuidance(missingOutputs));
    }
    const output = Object.hasOwn(args, "output") ? args["output"] : undefined;
    const completed = await options.completeExecution({
      executionId: execution.id,
      token,
      ...(output === undefined ? {} : { output }),
    });
    if (completed.status !== "succeeded") {
      reportFailure(
        new Error(`execution completion ended with status ${completed.status}`),
        {
          operation: "execution_capability.finish.transition",
          component: "execution_capabilities",
          executionId: execution.id,
        },
        { kind: "conflict" },
      );
      return toolFailure(
        "Execution could not be finished because its state changed. Reload its current status before finishing again.",
      );
    }
    await options.database.recordAgentExecutionHubAcknowledgement(execution.id, {
      kind: "finish_execution",
      status: "completed",
      observedAt: options.now?.() ?? new Date(),
    });
    return toolSuccess("Execution finished");
  } catch (error) {
    const failure = reportFailure(error, {
      operation: "execution_capability.finish",
      component: "execution_capabilities",
      executionId: execution.id,
    });
    return toolFailure(
      withReference(
        "Execution could not be finished. Check its current status and required outputs.",
        failure.requestId,
      ),
    );
  }
}

/**
 * Refusals the agent is meant to read and act on. They answer with their own message instead of
 * a reference and a retry hint.
 */
function isAgentFacingRefusal(
  error: unknown,
): error is
  | GuardrailRefusal
  | SlackAgentSurfaceError
  | SlackOutboundTextError
  | SlackReadMessagesError
  | SlackPostRefusal
  | SlackThreadGoneError {
  return (
    error instanceof GuardrailRefusal ||
    error instanceof SlackAgentSurfaceError ||
    error instanceof SlackOutboundTextError ||
    error instanceof SlackReadMessagesError ||
    error instanceof SlackPostRefusal ||
    error instanceof SlackThreadGoneError
  );
}

async function executeOutputCall(
  options: ExecutionCapabilityOptions,
  execution: AgentExecutionRecord,
  toolName: string,
  output: MaterializedOutputCapability,
  args: Record<string, unknown>,
) {
  const attempt = await options.database.beginAgentExecutionOutput(
    execution.id,
    output.declaration.type,
    output.declaration.max,
    options.now?.() ?? new Date(),
  );
  if (attempt === undefined) {
    reportFailure(
      new Error("execution output limit reached"),
      {
        operation: "execution_capability.output.limit",
        component: "execution_capabilities",
        executionId: execution.id,
      },
      { kind: "conflict" },
    );
    return toolFailure(`Output limit reached for ${output.declaration.type}`);
  }
  try {
    const result = await options.outputs.execute({
      agentExecutionId: execution.id,
      attemptId: attempt.id,
      toolType: output.declaration.type,
      args,
      outputContext: execution.outputContext,
      triggerContext: execution.triggerContext,
      organizationId: execution.organizationId,
      declaration: output.declaration,
      ...(execution.launchIntent?.guardrails === undefined
        ? {}
        : { guardrails: execution.launchIntent.guardrails }),
    });
    const recorded = await options.database.completeAgentExecutionOutput(
      execution.id,
      attempt.id,
      options.now?.() ?? new Date(),
    );
    if (recorded === undefined) throw new Error("output emission could not be recorded");
    // A read-only output answers with what it read; anything else only delivered.
    return typeof result === "string" ? toolSuccess(result) : toolSuccess("Output sent");
  } catch (error) {
    if (isAgentFacingRefusal(error)) {
      try {
        await options.database.failAgentExecutionOutput(
          execution.id,
          attempt.id,
          options.now?.() ?? new Date(),
        );
      } catch (recordError) {
        reportFailure(recordError, {
          operation: "execution_capability.output.record_failure",
          component: "execution_capabilities",
          executionId: execution.id,
        });
      }
      return toolFailure(error.message);
    }
    const failure = reportFailure(error, {
      operation: "execution_capability.output.deliver",
      component: "execution_capabilities",
      executionId: execution.id,
    });
    try {
      await options.database.failAgentExecutionOutput(
        execution.id,
        attempt.id,
        options.now?.() ?? new Date(),
      );
    } catch (recordError) {
      reportFailure(recordError, {
        operation: "execution_capability.output.record_failure",
        component: "execution_capabilities",
        executionId: execution.id,
      });
    }
    return toolFailure(
      withReference(
        failure.kind === "timeout"
          ? `Output delivery timed out and the outcome is unknown: the message may already have been posted. Do not resend the same text; check the destination before sending anything else.`
          : `Output delivery failed. Check the provider connection and output configuration before calling \`${toolName}\` again.`,
        failure.requestId,
      ),
    );
  }
}

async function closeCapabilityResource(
  resource: string,
  executionId: string,
  close: () => Promise<void>,
): Promise<void> {
  try {
    await close();
  } catch (error) {
    reportFailure(error, {
      operation: `execution_capability.${resource}.close`,
      component: "execution_capabilities",
      executionId,
    });
  }
}

interface JsonSchemaContract {
  schema: JsonSchema;
  validate(args: Record<string, unknown>): { valid: true } | { valid: false; message: string };
}

function finishExecutionContract(schema: JsonSchema): JsonSchemaContract {
  const compiled = compileJsonSchema(schema);
  return {
    schema,
    validate(args) {
      return compiled.validate(args)
        ? { valid: true }
        : {
            valid: false,
            message: validationMessage(compiled.validate.errors),
          };
    },
  };
}

function jsonSchemaContract(schema: JsonSchema): JsonSchemaContract {
  const compiled = compileJsonSchema(schema);
  return {
    schema,
    validate(args) {
      return compiled.validate(args)
        ? { valid: true }
        : {
            valid: false,
            message: validationMessage(compiled.validate.errors),
          };
    },
  };
}

function validationMessage(errors: readonly ErrorObject[] | null | undefined): string {
  const messages = formatJsonSchemaErrors(errors, "arguments");
  return messages.length === 0
    ? "Invalid arguments for tool"
    : `Invalid arguments for tool: ${messages.join("; ")}`;
}

function missingRequiredOutputs(
  execution: AgentExecutionRecord,
  materializedOutputs: readonly MaterializedOutputCapability[],
): readonly { type: string; toolName: string }[] {
  const toolsByType = new Map(
    materializedOutputs.map((output) => [output.declaration.type, output.capability.tool.name]),
  );
  return (execution.launchIntent?.allowOutputs ?? [])
    .filter((output) => output.required === true)
    .filter((output) => (execution.outputEmissions[output.type] ?? 0) < 1)
    .map((output) => ({
      type: output.type,
      toolName: toolsByType.get(output.type) ?? "unavailable",
    }));
}

function requiredOutputsGuidance(
  missingOutputs: readonly { type: string; toolName: string }[],
): string {
  const missing = missingOutputs
    .map((output) => `${output.type} (call \`${output.toolName}\`)`)
    .join(", ");
  return `Required output missing: ${missing}. Call the named Hub tool, then retry \`finish_execution\`.`;
}

function readBearerToken(header: string | undefined): string | undefined {
  const match = /^Bearer ([^\s]+)$/u.exec(header ?? "");
  return match?.[1];
}

function toolSuccess(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

function toolFailure(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true };
}
