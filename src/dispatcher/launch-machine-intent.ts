import type { AllowedOutput } from "../execution-capabilities/outputs.js";
import type { TriggerAgentConfig } from "../triggers/index.js";
import type { WorktreeTarget } from "../config/index.js";
import type { JsonValue } from "../config/compiler.js";
import type { CompiledGitHubAuthority } from "../config/github-authority.js";
import type { Guardrail } from "../workflows/guardrails.js";
import type { RuntimeWarning } from "../config/runtime-warning.js";
import type { CompiledMcpServers } from "../mcp/schema.js";

export const DEFAULT_STARTUP_TIMEOUT_MS = 120_000;

export interface DaemonEnvironmentTarget {
  kind: "daemon";
  daemonId: string;
  authoredSlug: string;
  cwd: string;
  env?: Record<string, string>;
  worktree?: WorktreeTarget;
}

/** One file the run's catalog offered to `load_instruction`. */
export interface LaunchInstruction {
  /** Path relative to `root`, as shown in the prompt catalog. */
  path: string;
  /** Catalog root from the automation YAML. */
  root: string;
}

export interface LaunchMachineIntent {
  continuation?: {
    key: string | null;
    compatibility: unknown;
    /** When false, an archived agent is not restored; a new agent is created. */
    restoreArchived?: boolean;
  };
  kind: "launch_machine";
  organizationId: string;
  projectId: string;
  triggerRunId: string;
  workflowStepRunId?: string;
  /** The trigger's name as the user wrote it; never the internal name of one of its events. */
  triggerName: string;
  environmentName: string;
  environment: DaemonEnvironmentTarget;
  env?: Readonly<Record<string, string>>;
  github?: CompiledGitHubAuthority;
  /** Authored workspace title, already rendered; absent means Hub's default workspace title. */
  title?: string;
  prompt: string;
  /**
   * Trigger values evaluated for this launch. A later `load_instruction` reads
   * them. Absent when the trigger declared none that could be evaluated yet.
   */
  values?: Readonly<Record<string, JsonValue>>;
  /** Files `load_instruction` may read for this run. Absent when the prompt has no catalog. */
  instructions?: readonly LaunchInstruction[];
  agent: TriggerAgentConfig;
  allowOutputs: readonly AllowedOutput[];
  /** Tool names this run must not use. Trigger and step lists are combined. */
  deniedTools?: readonly string[];
  /**
   * MCP servers declared on the step. Header values are templates, not secrets.
   * The daemon resolves them when it creates the agent session.
   */
  mcpServers?: CompiledMcpServers;
  /** Dotenv paths from env steps that already succeeded. Values are read at launch. */
  mcpEnvFiles?: readonly string[];
  /** When true, the provider's interactive question tool stays available. */
  allowQuestions?: boolean;
  /** Lead before the hard deadline. Absent means 10% of this run's max runtime. */
  runtimeWarning?: RuntimeWarning;
  /** Locale of the sentences sent to the agent. Absent reads as English. */
  locale?: string;
  replyGuard?: { matchesRegex: string };
  timeoutMs?: number;
  startupTimeoutMs?: number;
  idleTimeoutMs?: number;
  autoArchive: boolean;
  background: boolean;
  triggerContext: unknown;
  outputContext: unknown;
  outputSchema?: JsonValue;
  configurationRevisionId: string;
  deadlineAt?: Date;
  hubConfig: unknown;
  /** Rails copied from the run. Absent means this launch has no extra restriction. */
  guardrails?: readonly Guardrail[] | undefined;
}

export function buildLaunchMachineIntent(input: {
  organizationId: string;
  projectId: string;
  triggerRunId: string;
  configurationRevisionId: string;
  triggerName: string;
  environmentName: string;
  environment: DaemonEnvironmentTarget;
  env?: Readonly<Record<string, string>>;
  github?: CompiledGitHubAuthority;
  title?: string;
  prompt: string;
  instructions?: readonly LaunchInstruction[];
  agent: TriggerAgentConfig;
  allowOutputs: readonly AllowedOutput[];
  deniedTools?: readonly string[];
  allowQuestions?: boolean;
  runtimeWarning?: RuntimeWarning;
  locale?: string;
  replyGuard?: { matchesRegex: string };
  timeoutMs?: number;
  startupTimeoutMs?: number;
  idleTimeoutMs?: number;
  autoArchive: boolean;
  background: boolean;
  triggerContext: unknown;
  outputContext: unknown;
  hubConfig: unknown;
  guardrails?: readonly Guardrail[] | undefined;
}): LaunchMachineIntent {
  return {
    kind: "launch_machine",
    organizationId: input.organizationId,
    projectId: input.projectId,
    triggerRunId: input.triggerRunId,
    triggerName: input.triggerName,
    environmentName: input.environmentName,
    environment: input.environment,
    ...(input.env === undefined ? {} : { env: input.env }),
    ...(input.github === undefined ? {} : { github: input.github }),
    ...(input.title === undefined ? {} : { title: input.title }),
    prompt: input.prompt,
    ...(input.instructions === undefined || input.instructions.length === 0
      ? {}
      : { instructions: input.instructions }),
    agent: input.agent,
    allowOutputs: input.allowOutputs,
    ...(input.deniedTools === undefined ? {} : { deniedTools: input.deniedTools }),
    ...(input.allowQuestions === true ? { allowQuestions: true } : {}),
    ...(input.runtimeWarning === undefined ? {} : { runtimeWarning: input.runtimeWarning }),
    ...(input.locale === undefined ? {} : { locale: input.locale }),
    ...(input.replyGuard === undefined ? {} : { replyGuard: input.replyGuard }),
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    ...(input.startupTimeoutMs === undefined ? {} : { startupTimeoutMs: input.startupTimeoutMs }),
    ...(input.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: input.idleTimeoutMs }),
    autoArchive: input.autoArchive,
    background: input.background,
    triggerContext: input.triggerContext,
    outputContext: input.outputContext,
    configurationRevisionId: input.configurationRevisionId,
    hubConfig: input.hubConfig,
    ...(input.guardrails === undefined ? {} : { guardrails: input.guardrails }),
  };
}
