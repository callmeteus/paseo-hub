import type { WorktreeTarget } from "../config/index.js";
import type { CompiledAgent, JsonValue } from "../config/compiler.js";
import type {
  HubExecutionAgentSnapshot,
  HubExecutionAgentStreamEvent,
  HubProviderSnapshot,
} from "../hub/protocol.js";

export interface DaemonCreateAgentOptions {
  provider: string;
  /** Explicit agent title, shown beside the workspace title in Paseo. */
  title?: string;
  /** Title for the workspace the daemon creates for the agent, set once the agent exists. */
  workspaceTitle?: string;
  background?: boolean;
  mode?: string;
  model?: string;
  /** Daemon model router this chat is bound to; the router owns the fallback order. */
  modelRouterId?: string;
  thinkingOptionId?: string;
  providerOptions?: Readonly<Record<string, JsonValue>>;
  toolPolicy: ToolPolicy;
  /**
   * Tool names the provider session must not offer.
   * Sent only when the daemon advertises `hubDeniedTools`.
   */
  deniedTools?: readonly string[];
  /** Provider feature values, such as ACP auto-accept for an unattended run. */
  featureValues?: Readonly<Record<string, JsonValue>>;
  cwd: string;
  /**
   * Silence budget from the automation `idle_timeout`. It is stored on the agent
   * at creation. Prompts do not carry it.
   */
  idleTimeoutMs?: number;
  env: Record<string, string>;
  mcpServers?: Record<string, McpServerConfig>;
  worktree?: WorktreeTarget;
  /**
   * Prompt files written under `.paseo/automations/` in the run directory before the agent starts.
   * Absent when this run has no automations directory.
   */
  automationFiles?: readonly { path: string; content: string }[];
}

export interface McpToolRef {
  kind: "mcp";
  server: string;
  tool: string;
}

export interface ToolPolicy {
  preapproved: readonly McpToolRef[];
}

export interface McpHttpServerConfig {
  type: "http";
  url: string;
  headers?: Record<string, string>;
}

export interface McpStdioServerConfig {
  type: "stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export type McpServerConfig = McpHttpServerConfig | McpStdioServerConfig;

/** The daemon listed tools and one server failed. The message is already scrubbed. */
export class McpDaemonListError extends Error {
  constructor(
    readonly server: string,
    message: string,
  ) {
    super(message);
    this.name = "McpDaemonListError";
  }
}

export type DaemonTimelineItem = Extract<
  HubExecutionAgentStreamEvent,
  { type: "timeline" }
>["item"];

export type DaemonAgentStreamEvent = HubExecutionAgentStreamEvent;

export interface DaemonAgentStreamDaemonEvent {
  type: "agent_stream";
  executionId: string;
  agentId: string;
  event: DaemonAgentStreamEvent;
  timestamp: string;
}

export interface DaemonAgentUpdateEvent {
  type: "agent_update";
  executionId: string;
  agentId: string;
  agent: HubExecutionAgentSnapshot;
  timestamp: string;
}

export type DaemonEvent = DaemonAgentStreamDaemonEvent | DaemonAgentUpdateEvent;

export interface AgentValidationIssue {
  path: readonly (string | number)[];
  message: string;
}

export type AgentValidationVerdict =
  | { valid: true }
  | { valid: false; issues: readonly AgentValidationIssue[] };

export interface DaemonConnection {
  agents: import("./agents/index.js").AgentConnection;
  getProviderSnapshot(options: { cwd?: string }): Promise<HubProviderSnapshot>;
  refreshProviderSnapshot(options: { cwd?: string; providers?: string[] }): Promise<void>;
  /** The daemon's own answer about whether it can run this agent as configured. */
  validateAgentConfiguration(agent: CompiledAgent): Promise<AgentValidationVerdict>;
  /** True when this daemon writes `automationFiles` before the agent starts. */
  automationFilesSupported?: boolean;
  /** True when this daemon can list declared MCP tools before the agent starts. */
  mcpPreflightSupported?: boolean;
  /** True when this daemon applies `deniedTools` for the providers that can withhold tools. */
  deniedToolsSupported?: boolean;
  /**
   * Starts each server on the daemon machine and returns its tool names.
   * Throws {@link McpDaemonListError} when one server does not list.
   */
  preflightMcpServers?(
    servers: Record<string, McpServerConfig>,
    cwd: string,
  ): Promise<Record<string, readonly string[]>>;
}

/** A durable daemon request may have succeeded before its acknowledgement was lost. */
export class DaemonResponseLostError extends Error {
  constructor() {
    super("daemon response was lost");
    this.name = "DaemonResponseLostError";
  }
}
