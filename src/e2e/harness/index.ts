import { parseCompiledHubConfig } from "../../config/compiler.js";
import { createHmac } from "node:crypto";
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type { DatabaseRuntime } from "../../db/runtime/index.js";
import { createPostgresQueryRuntime } from "../../db/test-utils/runtime.js";
import { z } from "zod";
import { isHubFinishExecutionToolName } from "../../hub/protocol.js";
import { DispatchedManualRunSchema, ProblemSchema } from "../../public-api/contracts.js";
import { runCommand } from "./command.js";
import { HubFaultProxy } from "./fault-proxy.js";
import { SourcePaseo } from "./source-paseo.js";
import { SLACK_E2E_APP_ID, SLACK_E2E_SIGNING_SECRET, SLACK_E2E_TEAM_ID } from "./slack-fixture.js";
import { configurationBundleFixture } from "../../test-utils/configuration-bundle.js";
import { currentProjectConfigurationFiles } from "../../test-utils/current-project-configuration.js";

const exec = promisify(execFile);
const HUB_ROOT = process.cwd();
const MCP_STDIO_FIXTURE = join(HUB_ROOT, "src/e2e/harness/mcp-stdio-server.mjs");

let MACHINE_KEY = "";
const PROJECT_ID = "00000000-0000-4000-8000-000000000001";
const PROJECT_SLUG = "default";
const LooseStoredAgentSchema = z.object({
  id: z.string(),
  lastStatus: z.string().optional(),
  config: z
    .object({
      deniedTools: z.array(z.string()).optional(),
      providerOptions: z.record(z.string(), z.unknown()).optional(),
      mcpServers: z
        .record(z.string(), z.object({ url: z.string().optional() }).passthrough())
        .optional(),
    })
    .passthrough()
    .optional(),
  persistence: z.object({ sessionId: z.string().optional() }).passthrough().nullable().optional(),
  runtimeInfo: z
    .object({ sessionId: z.string().nullable().optional() })
    .passthrough()
    .nullable()
    .optional(),
});

type LooseStoredAgent = z.infer<typeof LooseStoredAgentSchema>;

function storedSessionId(record: LooseStoredAgent): string | undefined {
  const fromPersistence = record.persistence?.sessionId;
  if (fromPersistence !== undefined && fromPersistence.length > 0) return fromPersistence;
  const fromRuntime = record.runtimeInfo?.sessionId;
  return fromRuntime !== undefined && fromRuntime !== null && fromRuntime.length > 0
    ? fromRuntime
    : undefined;
}

function describeStoredAgent(record: LooseStoredAgent): string {
  return `${record.id} status=${record.lastStatus ?? "unknown"} session=${storedSessionId(record) ?? "none"} denied=${JSON.stringify(record.config?.deniedTools)} hub=${record.config?.mcpServers?.["hub"]?.url ?? "none"}`;
}

const PersistedDaemonAgentSchema = z.object({
  id: z.string(),
  lastStatus: z.enum(["error", "initializing", "idle", "running", "closed"]),
  config: z
    .object({
      mcpServers: z
        .record(z.string(), z.object({ url: z.string().optional() }).passthrough())
        .optional(),
      deniedTools: z.array(z.string()).optional(),
      providerOptions: z.record(z.string(), z.unknown()).optional(),
    })
    .passthrough(),
  persistence: z
    .object({
      sessionId: z.string(),
    })
    .passthrough()
    .nullable()
    .optional(),
});
const CanonicalToolCallSchema = z
  .object({
    type: z.literal("tool_call"),
    name: z.string(),
    status: z.enum(["running", "completed", "failed", "canceled"]),
  })
  .passthrough();
const EffectiveConfigurationSchema = z.object({
  environments: z.array(
    z
      .object({
        name: z.string(),
        cwd: z.string(),
        daemonId: z.string().uuid(),
      })
      .passthrough(),
  ),
  triggers: z.array(
    z
      .object({
        name: z.string(),
        steps: z.array(
          z
            .object({
              environment: z.unknown(),
              agent: z
                .object({
                  selector: z.string().optional(),
                  choices: z
                    .record(z.string(), z.object({ options: z.unknown().optional() }).passthrough())
                    .optional(),
                })
                .passthrough(),
              prompt: z.array(z.unknown()),
            })
            .passthrough(),
        ),
      })
      .passthrough(),
  ),
});

interface Enrollment {
  daemonId: string;
}

export type McpPreflightMode = "ready" | "missing-tool" | "unreachable";

interface ManualRun {
  executionId: string;
  agentId: string;
  provider?: string;
  processDescriptions?: string[];
}

interface PublicManualRun extends ManualRun {
  deliveryKey: string;
  providerEventReceiptId: string;
}

interface AmbiguousRunEvidence {
  providerEventReceiptId: string;
  executionId: string;
  beforeRestart: {
    receipts: number;
    executions: number;
    status: string;
    daemonId: string | null;
    agentId: string | null;
  };
}

interface ManagedChild {
  name: string;
  process: ChildProcess;
  logFile: string;
  output: string[];
}

interface HubE2EOptions {
  realAgent?: boolean;
}

export interface SourceCliBundleDeploymentEvidence {
  origin: string;
  dryRun: Record<string, unknown>;
  install: Record<string, unknown>;
  revisionsBeforeDryRun: number;
  revisionsAfterDryRun: number;
  revisionsAfterInstall: number;
  authoredFiles: readonly { path: string; content: string }[];
  effectiveConfiguration: {
    environments: readonly { name: string; cwd: string; daemonId: string }[];
    slackWorkerEnvironment: unknown;
    slackAgentSelector: string | undefined;
    codexOptions: unknown;
    classifierPartial: unknown;
  };
}

type RealAgentProvider = "claude" | "codex" | "opencode";
type DispatchedManualRun = z.infer<typeof DispatchedManualRunSchema>;

export interface ShutdownEvidence {
  durationMs: number;
  hubMs: number;
  daemonMs: number;
  ownedProcesses: string[];
  leakedProcesses: number[];
}

export class HubE2E {
  private root = "";
  private source: SourcePaseo | undefined;
  private workspace = "";
  private hubOrigin = "";
  private proxy: HubFaultProxy | undefined;
  private postgres: StartedPostgreSqlContainer | undefined;
  private pool: DatabaseRuntime | undefined;
  private hub: ManagedChild | undefined;
  private completionRunner: ManagedChild | undefined;
  private daemonHost = "";
  private acpRecordFile = "";
  private outputFile = "";
  private machineKeyFile = "";
  private completionGate = "";
  private completionJobs = "";
  private hubPort = 0;
  private stopped = false;
  private readonly realAgentLaunchEvidence = new Map<
    string,
    { provider: string; processDescriptions: string[] }
  >();

  private constructor(private readonly options: HubE2EOptions = {}) {}

  static async start(options: HubE2EOptions = {}): Promise<HubE2E> {
    const hub = new HubE2E(options);
    try {
      await hub.startResources();
      return hub;
    } catch (error) {
      await hub.stop();
      throw error;
    }
  }

  async connect(): Promise<Enrollment> {
    let status: Record<string, unknown>;
    try {
      status = await this.requireSource().connectWithCredential(
        this.requireProxy().origin,
        MACHINE_KEY,
      );
    } catch (error) {
      const enrollmentState = await this.requirePool().query<{
        enrollment_tokens: string;
        daemons: string;
      }>(
        `select
           (select count(*)::text from daemon_enrollment_tokens) as enrollment_tokens,
           (select count(*)::text from daemons) as daemons`,
      );
      throw new Error(
        `Hub connection failed ${JSON.stringify(enrollmentState.rows[0])}\n${this.failureArtifacts()}`,
        { cause: error },
      );
    }
    return { daemonId: requiredString(status, "daemonId") };
  }

  async daemonIsConnected(): Promise<void> {
    await this.observe(async () => {
      const result = await this.requirePool().query<{ connected: string }>(
        "select count(*)::text as connected from daemons where presence = 'connected'",
      );
      return result.rows[0]?.connected !== "0" && this.requireProxy().hubConnectionIsOpen();
    }, "daemon to become connected");
  }

  async status(): Promise<{ state: string }> {
    const status = await this.requireSource().status();
    return { state: requiredString(status, "state") };
  }

  requestProviderSnapshot(cwd = this.workspace): Promise<Record<string, unknown>> {
    return this.requireProxy().requestProviderSnapshot(cwd);
  }

  async deployCurrentProjectBundleWithSourceCli(): Promise<SourceCliBundleDeploymentEvidence> {
    const sourceFiles = (await currentProjectConfigurationFiles()).toSorted((left, right) =>
      left.path.localeCompare(right.path),
    );
    const projectRoot = join(this.root, "source-cli-project");
    for (const file of sourceFiles) {
      const destination = join(projectRoot, ...file.path.split("/"));
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, file.content);
    }

    const daemon = await this.requirePool().query<{ id: string }>(
      "select id from daemons where presence = 'connected' order by connected_at desc limit 1",
    );
    const connectedDaemonId = daemon.rows[0]?.id;
    if (!connectedDaemonId) {
      throw new Error("Connected daemon is unavailable for source CLI deployment");
    }
    await this.requirePool().query("update daemons set slug = 'local' where id = $1", [
      connectedDaemonId,
    ]);
    await this.requireSource().restart();
    await this.daemonIsConnected();
    await this.seedCurrentProjectResources();
    await this.waitForBundleProviders(sourceFiles);

    const revisionsBeforeDryRun = await this.configurationRevisionCount();
    const source = this.requireSource();
    const common = [
      "hub",
      "deploy",
      "-p",
      PROJECT_SLUG,
      "--hub",
      this.requireProxy().origin,
      "--api-key",
      MACHINE_KEY,
      "--json",
    ];
    const dryRun = await source
      .runFrom([...common, "--dry-run"], projectRoot)
      .catch(async (error) => {
        const diagnostic = await fetch(
          `${this.requireProxy().origin}/api/v1/configurations/validate`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${MACHINE_KEY}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ projectSlug: PROJECT_SLUG, files: sourceFiles }),
          },
        );
        throw new Error(
          `Source CLI dry-run failed; Hub validation returned HTTP ${diagnostic.status}: ${await diagnostic.text()}`,
          { cause: error },
        );
      });
    const revisionsAfterDryRun = await this.configurationRevisionCount();
    const install = await source.runFrom(common, projectRoot);
    const revisionsAfterInstall = await this.configurationRevisionCount();
    const active = await this.requirePool().query<{
      source_evidence: unknown;
      normalized_configuration: Record<string, unknown>;
    }>(
      `select revision.source_evidence, revision.normalized_configuration
       from projects project
       join project_configuration_revisions revision
         on revision.id = project.active_configuration_revision_id
       where project.id = $1`,
      [PROJECT_ID],
    );
    const revision = active.rows[0];
    if (revision === undefined) throw new Error("Source CLI install did not activate a revision");
    const bundle = z
      .object({
        bundle: z.object({
          files: z.array(z.object({ path: z.string(), content: z.string() })),
        }),
      })
      .parse(revision.source_evidence)
      .bundle.files.toSorted((left, right) => left.path.localeCompare(right.path));
    const effective = EffectiveConfigurationSchema.parse(revision.normalized_configuration);
    const slack = effective.triggers.find(({ name }) => name === "slack-request");
    const classifier = slack?.steps[0];
    const worker = slack?.steps[1];
    if (classifier === undefined || worker === undefined) {
      throw new Error("Source CLI install did not preserve the Slack classifier-to-worker flow");
    }
    return {
      origin: this.requireProxy().origin,
      dryRun,
      install,
      revisionsBeforeDryRun,
      revisionsAfterDryRun,
      revisionsAfterInstall,
      authoredFiles: bundle,
      effectiveConfiguration: {
        environments: effective.environments.map(({ name, cwd, daemonId }) => ({
          name,
          cwd,
          daemonId,
        })),
        slackWorkerEnvironment: worker.environment,
        slackAgentSelector: worker.agent.selector,
        codexOptions: worker.agent.choices?.["codex"]?.options,
        classifierPartial: classifier.prompt[0],
      },
    };
  }

  async createUnrelatedLocalAgent(): Promise<string> {
    const result = await this.cli([
      "run",
      "local unrelated activity",
      "--provider",
      "hub-e2e",
      "--detach",
      "--cwd",
      this.workspace,
      "--host",
      this.daemonHost,
      "--json",
    ]).catch((error: unknown) => {
      throw new Error(`Local agent creation failed\n${this.failureArtifacts()}`, { cause: error });
    });
    return requiredString(result, "agentId");
  }

  async installProductionConfiguration(
    prompt = "Deploy requested for phase-five-operator",
  ): Promise<void> {
    const daemon = await this.requirePool().query<{ slug: string }>(
      "select slug from daemons where presence = 'connected' order by connected_at desc limit 1",
    );
    const slug = daemon.rows[0]?.slug;
    if (!slug) throw new Error("Connected daemon has no daemon slug");
    const yaml = [
      "environments:",
      "  - name: phase-five",
      "    kind: daemon",
      `    daemon: ${slug}`,
      `    cwd: ${JSON.stringify(this.workspace)}`,
      "triggers:",
      "  - name: deploy",
      "    on: manual.run",
      "    max_runtime: 2h",
      "    filters:",
      "      from_users: [phase-five-operator]",
      "    steps:",
      "      - id: deploy-step",
      "        environment: phase-five",
      "        max_runtime: 1h",
      "        idle_timeout: 5m",
      "        auto_archive: true",
      "        agent:",
      "          provider: hub-e2e",
      `        prompt: [{ text: ${JSON.stringify(prompt)} }]`,
      "        allow_outputs:",
      "          - type: hub.e2e",
      "  - name: e2e-discord",
      "    on: e2e.discord",
      "    max_runtime: 2h",
      "    filters:",
      "      from_users: [phase-five-operator]",
      "    steps:",
      "      - id: e2e-step",
      "        environment: phase-five",
      "        max_runtime: 1h",
      "        idle_timeout: 5m",
      "        auto_archive: true",
      "        agent:",
      "          provider: hub-e2e",
      '        prompt: [{ text: "Deploy mcp-capability for phase-five-operator" }] ',
      "        allow_outputs:",
      "          - type: discord.reply",
      "  - name: credential-restart",
      "    on: manual.run",
      "    max_runtime: 2h",
      "    filters:",
      "      from_users: [phase-five-operator]",
      "    steps:",
      "      - id: credential-step",
      "        environment: phase-five",
      "        max_runtime: 1h",
      "        idle_timeout: 5m",
      "        auto_archive: true",
      "        github:",
      "          connection: getpaseo-github",
      "          repositories: [getpaseo/paseo]",
      "          permissions: {contents: write}",
      "        agent:",
      "          provider: hub-e2e",
      '        prompt: [{ text: "Deploy credential-restart for phase-five-operator" }]',
      "  - name: restart",
      "    on: manual.run",
      "    max_runtime: 2h",
      "    filters:",
      "      from_users: [phase-five-operator]",
      "    steps:",
      "      - id: restart-step",
      "        environment: phase-five",
      "        max_runtime: 1h",
      "        idle_timeout: 5m",
      "        auto_archive: true",
      "        agent:",
      "          provider: hub-e2e",
      '        prompt: [{ text: "daemon-restart" }] ',
    ].join("\n");
    const response = await fetch(`${this.requireProxy().origin}/api/v1/configurations/install`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${MACHINE_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ projectSlug: PROJECT_SLUG, files: configurationBundleFixture(yaml) }),
    });
    if (response.status !== 201) {
      throw new Error(
        `install production configuration returned HTTP ${response.status}: ${await response.text()}`,
      );
    }
  }

  /**
   * Installs the capability trigger with a declared stdio MCP server.
   *
   * `ready` lists `alpha` and requires it. `missing-tool` lists `alpha` and
   * requires `beta`. `unreachable` declares a process that exits before the
   * preflight can start a session.
   */
  async installMcpPreflightConfiguration(mode: McpPreflightMode): Promise<void> {
    const daemon = await this.requirePool().query<{ slug: string }>(
      "select slug from daemons where presence = 'connected' order by connected_at desc limit 1",
    );
    const slug = daemon.rows[0]?.slug;
    if (!slug) throw new Error("Connected daemon has no daemon slug");
    const mcpServers =
      mode === "unreachable"
        ? [
            "        mcp_servers:",
            "          broken:",
            `            command: ${JSON.stringify(process.execPath)}`,
            `            args: ["-e", "process.exit(1)"]`,
            "            required_tools: [alpha]",
          ]
        : [
            "        mcp_servers:",
            "          local:",
            `            command: ${JSON.stringify(process.execPath)}`,
            `            args: [${JSON.stringify(MCP_STDIO_FIXTURE)}]`,
            "            env:",
            "              PASEO_E2E_MCP_TOOLS: alpha",
            `            required_tools: [${mode === "missing-tool" ? "beta" : "alpha"}]`,
          ];
    const yaml = [
      "environments:",
      "  - name: mcp-preflight",
      "    kind: daemon",
      `    daemon: ${slug}`,
      `    cwd: ${JSON.stringify(this.workspace)}`,
      "triggers:",
      "  - name: e2e-discord",
      "    on: e2e.discord",
      "    max_runtime: 2h",
      "    filters:",
      "      from_users: [phase-five-operator]",
      "    steps:",
      "      - id: mcp-step",
      "        environment: mcp-preflight",
      "        max_runtime: 1h",
      "        idle_timeout: 5m",
      "        auto_archive: true",
      "        agent:",
      "          provider: hub-e2e",
      ...mcpServers,
      '        prompt: [{ text: "Deploy mcp-capability for phase-five-operator" }] ',
      "        allow_outputs:",
      "          - type: discord.reply",
    ].join("\n");
    const response = await fetch(`${this.requireProxy().origin}/api/v1/configurations/install`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${MACHINE_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ projectSlug: PROJECT_SLUG, files: configurationBundleFixture(yaml) }),
    });
    if (response.status !== 201)
      throw new Error(
        `install ${mode} MCP preflight configuration returned HTTP ${response.status}: ${await response.text()}`,
      );
    await this.enableConversationContinuation("e2e-discord");
  }

  /**
   * Installs an OpenCode trigger that denies one tool from a declared server.
   *
   * The denied name is the one the OpenCode session uses: the server name, an
   * underscore, then the tool name.
   */
  async installDeniedToolsConfiguration(): Promise<void> {
    const daemon = await this.requirePool().query<{ slug: string }>(
      "select slug from daemons where presence = 'connected' order by connected_at desc limit 1",
    );
    const slug = daemon.rows[0]?.slug;
    if (!slug) throw new Error("Connected daemon has no daemon slug");
    const yaml = [
      "environments:",
      "  - name: denied-tools",
      "    kind: daemon",
      `    daemon: ${slug}`,
      `    cwd: ${JSON.stringify(this.workspace)}`,
      "triggers:",
      "  - name: e2e-discord",
      "    on: e2e.discord",
      "    max_runtime: 2h",
      "    filters:",
      "      from_users: [phase-five-operator]",
      "    steps:",
      "      - id: denied-step",
      "        environment: denied-tools",
      "        max_runtime: 1h",
      "        idle_timeout: 5m",
      "        auto_archive: true",
      "        denied_tools: [local_beta]",
      "        agent:",
      "          provider: opencode",
      "        mcp_servers:",
      "          local:",
      `            command: ${JSON.stringify(process.execPath)}`,
      `            args: [${JSON.stringify(MCP_STDIO_FIXTURE)}]`,
      "            env:",
      "              PASEO_E2E_MCP_TOOLS: alpha,beta",
      '        prompt: [{ text: "Reply with exactly denied-tools-ready. Do not call tools." }] ',
      "        allow_outputs:",
      "          - type: discord.reply",
    ].join("\n");
    const response = await fetch(`${this.requireProxy().origin}/api/v1/configurations/install`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${MACHINE_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ projectSlug: PROJECT_SLUG, files: configurationBundleFixture(yaml) }),
    });
    if (response.status !== 201)
      throw new Error(
        `install denied-tools configuration returned HTTP ${response.status}: ${await response.text()}`,
      );
    await this.enableConversationContinuation("e2e-discord");
  }

  /**
   * Installs a Slack trigger whose MCP server asks for confirmation before its
   * tool answers. `timeout_seconds` keeps a broken case short.
   */
  async installMcpElicitationConfiguration(): Promise<void> {
    const daemon = await this.requirePool().query<{ slug: string }>(
      "select slug from daemons where presence = 'connected' order by connected_at desc limit 1",
    );
    const slug = daemon.rows[0]?.slug;
    if (!slug) throw new Error("Connected daemon has no daemon slug");
    const yaml = [
      "environments:",
      "  - name: mcp-elicitation",
      "    kind: daemon",
      `    daemon: ${slug}`,
      `    cwd: ${JSON.stringify(this.workspace)}`,
      "triggers:",
      "  - name: e2e-slack",
      "    on: e2e.slack",
      "    max_runtime: 2h",
      "    filters:",
      "      from_users: [phase-five-operator]",
      "    steps:",
      "      - id: elicit-step",
      "        environment: mcp-elicitation",
      "        max_runtime: 1h",
      "        idle_timeout: 5m",
      "        auto_archive: true",
      "        agent:",
      "          provider: hub-e2e",
      "        mcp_servers:",
      "          local:",
      `            command: ${JSON.stringify(process.execPath)}`,
      `            args: [${JSON.stringify(MCP_STDIO_FIXTURE)}]`,
      "            env:",
      "              PASEO_E2E_MCP_TOOLS: alpha",
      "              PASEO_E2E_MCP_ELICIT: '1'",
      "            required_tools: [alpha]",
      "            elicitation:",
      "              approvers: [phase-five-operator]",
      "              timeout_seconds: 60",
      '        prompt: [{ text: "Deploy mcp-elicitation for phase-five-operator" }] ',
      "        allow_outputs:",
      "          - type: discord.reply",
    ].join("\n");
    const response = await fetch(`${this.requireProxy().origin}/api/v1/configurations/install`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${MACHINE_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ projectSlug: PROJECT_SLUG, files: configurationBundleFixture(yaml) }),
    });
    if (response.status !== 201)
      throw new Error(
        `install MCP elicitation configuration returned HTTP ${response.status}: ${await response.text()}`,
      );
    await this.enableConversationContinuation("e2e-slack");
  }

  /** A hook card the fake Slack client drew, in the order it was drawn. */
  async slackCardEvents(): Promise<Array<Record<string, unknown>>> {
    return (await readJsonLines(this.outputFile)).filter(
      (record) =>
        record["type"] === "slack_message" ||
        record["type"] === "slack_update" ||
        record["type"] === "slack_ephemeral",
    );
  }

  /** Waits for one Slack confirmation card and reads what a person would see. */
  async waitForElicitationCard(timeoutMs = 60_000): Promise<{
    messageTs: string;
    requestId: string;
    text: string;
  }> {
    let card: { messageTs: string; requestId: string; text: string } | undefined;
    await this.observe(
      async () => {
        const events = await this.slackCardEvents();
        const found = events.find((record) => {
          if (record["type"] !== "slack_message") return false;
          return elicitationBlocks(record["blocks"]) !== undefined;
        });
        if (found === undefined) return false;
        const blocks = elicitationBlocks(found["blocks"]);
        const actions = blocks?.find((block) => block["block_id"] === "paseo_elicitation");
        const elements = actions?.["elements"];
        const first = Array.isArray(elements) ? recordField(elements[0]) : undefined;
        const requestId = first?.["value"];
        const ts = found["ts"];
        const text = found["text"];
        if (typeof ts !== "string" || typeof requestId !== "string") return false;
        card = { messageTs: ts, requestId, text: typeof text === "string" ? text : "" };
        return true;
      },
      "Slack elicitation card",
      timeoutMs,
    );
    return card!;
  }

  /** Waits for one execution to reach a terminal status. */
  async waitForExecutionStatus(
    executionId: string,
    status: "succeeded" | "failed",
    timeoutMs = 120_000,
  ): Promise<{ status: string; result: unknown }> {
    let row: { status: string; result: unknown } | undefined;
    await this.observe(
      async () => {
        const result = await this.requirePool().query<{ status: string; result: unknown }>(
          "select status, result from agent_executions where id = $1",
          [executionId],
        );
        row = result.rows[0];
        return row?.status === status;
      },
      `execution ${status}`,
      timeoutMs,
    );
    return row!;
  }

  /** Clicks one of the card's buttons the way Slack would. */
  async clickElicitationCard(input: {
    channelId: string;
    messageTs: string;
    requestId: string;
    decision: "allow" | "decline";
    userId?: string;
  }): Promise<void> {
    const payload = JSON.stringify({
      type: "block_actions",
      api_app_id: SLACK_E2E_APP_ID,
      team: { id: SLACK_E2E_TEAM_ID },
      channel: { id: input.channelId },
      user: { id: input.userId ?? "phase-five-operator" },
      message: { ts: input.messageTs, thread_ts: input.messageTs, text: "" },
      actions: [
        {
          action_id: input.decision === "allow" ? "paseo_elicit_allow" : "paseo_elicit_decline",
          action_ts: input.messageTs,
          value: input.requestId,
          text: { type: "plain_text", text: input.decision },
        },
      ],
    });
    // Slack signs the form body, not the JSON inside it.
    const body = `payload=${encodeURIComponent(payload)}`;
    const timestamp = String(Math.floor(Date.now() / 1_000));
    const signature = createHmac("sha256", SLACK_E2E_SIGNING_SECRET)
      .update(`v0:${timestamp}:${body}`)
      .digest("hex");
    const response = await fetch(
      `${this.requireProxy().origin}/api/integrations/slack/interactivity`,
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-slack-request-timestamp": timestamp,
          "x-slack-signature": `v0=${signature}`,
        },
        body,
      },
    );
    if (response.status !== 200)
      throw new Error(
        `Slack interactivity returned HTTP ${response.status}: ${await response.text()}`,
      );
  }

  /** Waits for the MCP tool result the fake agent recorded. */
  async waitForElicitationResult(executionId: string): Promise<Record<string, unknown>> {
    let found: Record<string, unknown> | undefined;
    await this.observe(() => {
      return readJsonLines(this.acpRecordFile).then((records) => {
        const record = records.find((entry) => entry["executionId"] === executionId);
        if (record === undefined) return false;
        const elicitation = recordField(record["elicitation"]);
        if (elicitation === undefined) return false;
        found = elicitation;
        return true;
      });
    }, "agent elicitation result");
    return found!;
  }

  /** A workflow step cannot author continuation, so it is set on the compiled revision. */
  private async enableConversationContinuation(triggerName: string): Promise<void> {
    const result = await this.requirePool().query<{
      id: string;
      normalized_configuration: unknown;
    }>(
      `select r.id, r.normalized_configuration from project_configuration_revisions r
       join projects p on p.active_configuration_revision_id = r.id where p.id = $1`,
      [PROJECT_ID],
    );
    const row = result.rows[0];
    if (!row) throw new Error("Missing test configuration");
    const configuration = structuredClone(parseCompiledHubConfig(row.normalized_configuration));
    const trigger = configuration.triggers.find((item) => item.name === triggerName);
    if (!trigger) throw new Error(`Missing trigger ${triggerName}`);
    for (const step of trigger.steps) step.continuation = { mode: "conversation" };
    await this.requirePool().query(
      "update project_configuration_revisions set normalized_configuration = $2 where id = $1",
      [row.id, configuration],
    );
  }

  /**
   * Waits for the run a test trigger created to fail before any agent exists and
   * returns the recorded reason plus the sentence the fake Discord provider
   * posted as the conversation notice.
   */
  async mcpPreflightFailure(deliveryId: string): Promise<{
    executionId: string;
    agentId: string | null;
    failureReason: string | null;
    notice: string | null;
  }> {
    const executionId = await this.executionForTestTriggerDelivery(deliveryId);
    await this.observe(async () => {
      const result = await this.requirePool().query<{ status: string }>(
        "select status from agent_executions where id = $1",
        [executionId],
      );
      return result.rows[0]?.status === "failed";
    }, "MCP preflight execution to fail");
    await this.observe(
      async () =>
        (await readJsonLines(this.outputFile)).some(
          (value) => value["type"] === "conversation_notice" && value["deliveryId"] === deliveryId,
        ),
      "MCP preflight conversation notice",
    );
    const [execution, run, outputs] = await Promise.all([
      this.requirePool().query<{ daemon_agent_id: string | null }>(
        "select daemon_agent_id from agent_executions where id = $1",
        [executionId],
      ),
      this.requirePool().query<{ failure_reason: string | null }>(
        `select coalesce(runs.failure_reason, steps.failure_reason) as failure_reason
           from trigger_runs runs
           join provider_event_receipts receipts on receipts.id = runs.provider_event_receipt_id
           left join workflow_step_runs steps on steps.trigger_run_id = runs.id
          where receipts.delivery_id = $1
          order by steps.ordinal nulls last
          limit 1`,
        [deliveryId],
      ),
      readJsonLines(this.outputFile),
    ]);
    const notice = outputs.find(
      (value) => value["type"] === "conversation_notice" && value["deliveryId"] === deliveryId,
    );
    return {
      executionId,
      agentId: execution.rows[0]?.daemon_agent_id ?? null,
      failureReason: run.rows[0]?.failure_reason ?? null,
      notice: typeof notice?.["text"] === "string" ? notice["text"] : null,
    };
  }

  /**
   * Waits until the daemon has stored an OpenCode session for a trigger that
   * denies tools, then returns the stored deny list and the daemon log.
   */
  async deniedToolsSession(deliveryId: string): Promise<{
    agentId: string;
    sessionId: string;
    deniedTools: readonly string[];
    providerOptions: Record<string, unknown> | undefined;
    log: string;
  }> {
    await this.executionForTestTriggerDelivery(deliveryId);
    const deadline = Date.now() + 60_000;
    let seen = "no agent files";
    while (Date.now() < deadline) {
      const records = await this.readStoredDaemonAgents();
      seen = records.map(describeStoredAgent).join("\n") || "no agent files";
      const agent = records.find((record) => {
        const sessionId = storedSessionId(record);
        return (
          record.config?.deniedTools?.includes("local_beta") === true &&
          sessionId !== undefined &&
          sessionId.length > 0
        );
      });
      const sessionId = agent === undefined ? undefined : storedSessionId(agent);
      const deniedTools = agent?.config?.deniedTools;
      if (agent !== undefined && sessionId !== undefined && deniedTools !== undefined) {
        return {
          agentId: agent.id,
          sessionId,
          deniedTools,
          providerOptions: agent.config?.providerOptions,
          log: this.requireSource().daemonLog(),
        };
      }
      await new Promise((done) => setTimeout(done, 200));
    }
    const home = this.requireSource().paths.paseoHome;
    const listing = await readdir(home).catch((error: unknown) => [String(error)]);
    const log = this.requireSource().daemonLog();
    const relevant = log
      .split("\n")
      .filter((line) =>
        /denied|error|Error|opencode|OpenCode|create_agent|unrecognized|Unrecognized|cannot deny/iu.test(
          line,
        ),
      )
      .slice(-40)
      .join("\n");
    throw new Error(
      `Timed out waiting for OpenCode session for a trigger that denies tools\nhome=${home} entries=${listing.join(",")}\n${seen}\n${relevant}`,
    );
  }

  async installRealAgentConfiguration(provider: RealAgentProvider): Promise<void> {
    const daemon = await this.requirePool().query<{ slug: string }>(
      "select slug from daemons where presence = 'connected' order by connected_at desc limit 1",
    );
    const slug = daemon.rows[0]?.slug;
    if (!slug) throw new Error("Connected daemon has no daemon slug");
    const yaml = [
      "environments:",
      "  - name: real-agent",
      "    kind: daemon",
      `    daemon: ${slug}`,
      `    cwd: ${JSON.stringify(this.workspace)}`,
      "triggers:",
      "  - name: finalize",
      "    on: manual.run",
      "    max_runtime: 2h",
      "    filters:",
      "      from_users: [real-agent-operator]",
      "    steps:",
      "      - id: finalize-step",
      "        environment: real-agent",
      "        max_runtime: 1h",
      "        idle_timeout: 5m",
      "        auto_archive: true",
      "        agent:",
      `          provider: ${provider}`,
      ...realAgentOptionsYaml(provider),
      '        prompt: [{ text: "Call the finish_execution MCP tool exactly once. Do not use curl, shell, or direct HTTP." }] ',
    ].join("\n");
    const response = await fetch(`${this.requireProxy().origin}/api/v1/configurations/install`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${MACHINE_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ projectSlug: PROJECT_SLUG, files: configurationBundleFixture(yaml) }),
    });
    assertStatus(response, 201, "install real-agent configuration");
  }

  async installRealAgentRoutingConfiguration(provider: RealAgentProvider): Promise<void> {
    const daemon = await this.requirePool().query<{ slug: string }>(
      "select slug from daemons where presence = 'connected' order by connected_at desc limit 1",
    );
    const slug = daemon.rows[0]?.slug;
    if (!slug) throw new Error("Connected daemon has no daemon slug");
    const yaml = [
      "environments:",
      "  - name: real-agent-routing",
      "    kind: daemon",
      `    daemon: ${slug}`,
      `    cwd: ${JSON.stringify(this.workspace)}`,
      "triggers:",
      "  - name: route",
      "    on: manual.run",
      "    max_runtime: 2h",
      "    inputs:",
      "      repo:",
      "        type: string",
      "        choices: [paseo, hub]",
      "    values:",
      "      selected: '${{ paseo.inputs.repo ?? steps.classify.outputs.repo }}'",
      "    filters:",
      "      from_users: [real-agent-routing-operator]",
      "    steps:",
      "      - id: classify",
      "        if: '${{ paseo.inputs.repo == null }}'",
      "        environment: real-agent-routing",
      "        max_runtime: 1h",
      "        idle_timeout: 5m",
      "        auto_archive: true",
      "        agent:",
      `          provider: ${provider}`,
      ...realAgentOptionsYaml(provider),
      '        prompt: [{ text: "Classify the request and call finish_execution exactly once with output {repo: hub}. Do not use curl, shell, or direct HTTP. Request: ${{ paseo.prompt }}" }] ',
      "        output:",
      "          schema:",
      "            type: object",
      "            additionalProperties: false",
      "            required: [repo]",
      "            properties:",
      "              repo:",
      "                type: string",
      "                enum: [paseo, hub]",
      "      - id: work-paseo",
      "        if: \"${{ values.selected == 'paseo' }}\"",
      "        environment: real-agent-routing",
      "        max_runtime: 1h",
      "        idle_timeout: 5m",
      "        auto_archive: true",
      "        agent:",
      `          provider: ${provider}`,
      ...realAgentOptionsYaml(provider),
      '        prompt: [{ text: "Call finish_execution exactly once. Do not use curl, shell, or direct HTTP." }] ',
      "      - id: work-hub",
      "        if: \"${{ values.selected == 'hub' }}\"",
      "        environment: real-agent-routing",
      "        max_runtime: 1h",
      "        idle_timeout: 5m",
      "        auto_archive: true",
      "        agent:",
      `          provider: ${provider}`,
      ...realAgentOptionsYaml(provider),
      '        prompt: [{ text: "Call finish_execution exactly once. Do not use curl, shell, or direct HTTP." }] ',
    ].join("\n");
    const response = await fetch(`${this.requireProxy().origin}/api/v1/configurations/install`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${MACHINE_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ projectSlug: PROJECT_SLUG, files: configurationBundleFixture(yaml) }),
    });
    assertStatus(response, 201, "install real-agent routing configuration");
  }

  async runManual(
    deliveryKey: string,
    service: string,
    trigger = "deploy",
  ): Promise<PublicManualRun> {
    const dispatch = await this.dispatchManualRun({
      trigger,
      actor: "phase-five-operator",
      deliveryKey,
      input: { service },
    });
    return this.waitForManualRun(dispatch);
  }

  async runRealAgentManual(deliveryKey: string): Promise<PublicManualRun> {
    return this.runRealAgentWorkflow(deliveryKey, "", "finalize", "real-agent-operator");
  }

  async runRealAgentRouting(deliveryKey: string, input: string): Promise<PublicManualRun> {
    return this.runRealAgentWorkflow(deliveryKey, input, "route", "real-agent-routing-operator");
  }

  private async runRealAgentWorkflow(
    deliveryKey: string,
    input: string,
    trigger: string,
    actor: string,
  ): Promise<PublicManualRun> {
    const dispatch = await this.dispatchManualRun({ trigger, actor, deliveryKey, input });
    const run = await this.waitForManualRun(dispatch);
    const source = this.requireSource();
    const [provider, processDescriptions] = await Promise.all([
      source.agentProvider(run.agentId),
      source.processDescriptions(),
    ]);
    this.realAgentLaunchEvidence.set(deliveryKey, {
      provider,
      processDescriptions,
    });
    return { ...run, provider, processDescriptions };
  }

  async realAgentRoutingEvidence(
    run: PublicManualRun,
    provider: RealAgentProvider = "codex",
  ): Promise<{
    runStatus: string;
    steps: Array<{ stepId: string; status: string; output: unknown }>;
    providerEvidence: Array<{
      stepId: string;
      requestedProvider: string;
      sourceProvider: string;
      completedToolCall: boolean;
      processDescriptions: string[];
    }>;
  }> {
    let evidence:
      | {
          runStatus: string;
          steps: Array<{
            stepId: string;
            status: string;
            output: unknown;
            agentId: string | null;
            requestedProvider: string | null;
          }>;
        }
      | undefined;
    await this.observe(
      async () => {
        const result = await this.requirePool().query<{
          run_status: string;
          step_id: string;
          step_status: string;
          output: unknown;
          agent_id: string | null;
          requested_provider: string | null;
        }>(
          `select runs.status as run_status,
                  steps.step_id,
                  steps.status as step_status,
                  steps.output,
                  executions.daemon_agent_id as agent_id,
                  executions.launch_intent->'agent'->>'provider' as requested_provider
         from trigger_runs runs
         join provider_event_receipts receipts on receipts.id = runs.provider_event_receipt_id
         join workflow_step_runs steps on steps.trigger_run_id = runs.id
         left join agent_executions executions on executions.id = steps.agent_execution_id
         where receipts.id = $1
         order by steps.ordinal`,
          [run.providerEventReceiptId],
        );
        if (result.rows.length !== 3 || result.rows[0]?.run_status !== "succeeded") return false;
        evidence = {
          runStatus: result.rows[0].run_status,
          steps: result.rows.map((row) => ({
            stepId: row.step_id,
            status: row.step_status,
            output: row.output,
            agentId: row.agent_id,
            requestedProvider: row.requested_provider,
          })),
        };
        return true;
      },
      `${provider} routing workflow to finish`,
      300_000,
    );
    if (evidence === undefined) throw new Error("routing evidence unavailable");
    const providerEvidence = await Promise.all(
      evidence.steps
        .filter(
          (
            step,
          ): step is typeof step & {
            agentId: string;
            requestedProvider: string;
          } =>
            step.status === "succeeded" && step.agentId !== null && step.requestedProvider !== null,
        )
        .map(async (step) => {
          const source = this.requireSource();
          const sourceProvider = await source.agentProvider(step.agentId);
          const rawTimeline = await source.canonicalAgentTimeline(step.agentId);
          const processDescriptions =
            this.realAgentLaunchEvidence.get(run.deliveryKey)?.processDescriptions ??
            (await source.processDescriptions());
          const timeline = rawTimeline.flatMap((item) => {
            const parsed = CanonicalToolCallSchema.safeParse(item);
            return parsed.success ? [parsed.data] : [];
          });
          return {
            stepId: step.stepId,
            requestedProvider: step.requestedProvider,
            sourceProvider,
            completedToolCall: timeline.some(
              (item) => isHubFinishExecutionToolName(item.name) && item.status === "completed",
            ),
            processDescriptions,
          };
        }),
    );
    for (const item of providerEvidence) {
      if (item.requestedProvider !== provider || item.sourceProvider !== provider) {
        throw new Error(`real ${provider} provider selection mismatch: ${JSON.stringify(item)}`);
      }
      if (!item.completedToolCall) {
        throw new Error(`real ${provider} step ${item.stepId} has no completed finish tool call`);
      }
      const binary = realAgentProcessPattern(provider);
      if (!item.processDescriptions.some((description) => binary.test(description))) {
        throw new Error(
          `real ${provider} process evidence missing for step ${item.stepId}: ${JSON.stringify(item.processDescriptions)}`,
        );
      }
    }
    return {
      runStatus: evidence.runStatus,
      steps: evidence.steps.map(({ stepId, status, output }) => ({
        stepId,
        status,
        output,
      })),
      providerEvidence,
    };
  }

  async realAgentCompletionEvidence(
    run: ManualRun,
    provider: RealAgentProvider = "codex",
  ): Promise<{
    status: string;
    completedByAgent: boolean;
    completedToolCall: boolean;
    completionHelperLaunched: boolean;
    sourceProvider: string;
    processDescriptions: string[];
  }> {
    let completedToolCall = false;
    let lastObserved: {
      status: string | null;
      completedByAgentAt: string | null;
    } = {
      status: null,
      completedByAgentAt: null,
    };
    try {
      await this.observe(
        async () => {
          const result = await this.requirePool().query<{
            status: string;
            completed_by_agent_at: Date | null;
          }>("select status, completed_by_agent_at from agent_executions where id = $1", [
            run.executionId,
          ]);
          lastObserved = {
            status: result.rows[0]?.status ?? null,
            completedByAgentAt: result.rows[0]?.completed_by_agent_at?.toISOString() ?? null,
          };
          if (
            result.rows[0]?.status !== "succeeded" ||
            result.rows[0].completed_by_agent_at === null
          )
            return false;
          const rawTimeline = await this.requireSource().canonicalAgentTimeline(run.agentId);
          const timeline = rawTimeline.flatMap((item) => {
            const parsed = CanonicalToolCallSchema.safeParse(item);
            return parsed.success ? [parsed.data] : [];
          });
          completedToolCall = timeline.some(
            (item) => isHubFinishExecutionToolName(item.name) && item.status === "completed",
          );
          return completedToolCall;
        },
        `real ${provider} agent to finish through Hub MCP`,
        240_000,
      );
    } catch (error) {
      throw new Error(
        `real ${provider} completion evidence missing: ${JSON.stringify(lastObserved)}`,
        { cause: error },
      );
    }
    const result = await this.requirePool().query<{
      status: string;
      completed_by_agent_at: Date | null;
    }>("select status, completed_by_agent_at from agent_executions where id = $1", [
      run.executionId,
    ]);
    const row = result.rows[0] ?? {};
    const sourceProvider = await this.requireSource().agentProvider(run.agentId);
    if (sourceProvider !== provider || run.provider !== provider) {
      throw new Error(
        `real ${provider} provider selection mismatch: ${JSON.stringify({
          requestedProvider: provider,
          hubProvider: run.provider,
          sourceProvider,
        })}`,
      );
    }
    const processDescriptions = run.processDescriptions ?? [];
    const binary = realAgentProcessPattern(provider);
    if (!processDescriptions.some((description) => binary.test(description))) {
      throw new Error(
        `real ${provider} process evidence missing: ${JSON.stringify(processDescriptions)}`,
      );
    }
    return {
      status: requiredString(row, "status"),
      completedByAgent: result.rows[0]?.completed_by_agent_at instanceof Date,
      completedToolCall,
      completionHelperLaunched: this.completionRunner !== undefined,
      sourceProvider,
      processDescriptions,
    };
  }

  async dispatchTestTrigger(
    deliveryKey: string,
    conversation?: string,
    source = "e2e.discord",
  ): Promise<void> {
    const response = await fetch(`${this.requireProxy().origin}/test/trigger`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        organizationId: "hub-e2e",
        projectId: PROJECT_ID,
        source,
        deliveryId: deliveryKey,
        payload: conversation === undefined ? {} : { conversation },
      }),
    });
    if (response.status !== 200) {
      throw new Error(
        `run capability trigger returned HTTP ${response.status}: ${await response.text()}\n${this.failureArtifacts()}`,
      );
    }
  }

  async runCapabilityTrigger(deliveryKey: string, conversation?: string): Promise<ManualRun> {
    await this.dispatchTestTrigger(deliveryKey, conversation);
    const executionId = await this.executionForTestTriggerDelivery(deliveryKey);
    await this.observe(async () => {
      const execution = await this.requirePool().query<{
        daemon_agent_id: string | null;
        status: string;
        result: unknown;
      }>("select daemon_agent_id, status, result from agent_executions where id = $1", [
        executionId,
      ]);
      if (execution.rows[0]?.status === "failed")
        throw new Error(JSON.stringify(execution.rows[0].result));
      return execution.rows[0]?.daemon_agent_id != null;
    }, "capability execution association");
    const execution = await this.requirePool().query<{
      daemon_agent_id: string;
    }>("select daemon_agent_id from agent_executions where id = $1", [executionId]);
    return {
      executionId,
      agentId: requiredString({ agentId: execution.rows[0]?.daemon_agent_id }, "agentId"),
    };
  }

  async completedRun(executionId: string) {
    await this.observe(() => this.outputIsPersisted(executionId), "manual run output");
    const launchRecord = (await readJsonLines(this.acpRecordFile)).find(
      (record) => record["executionId"] === executionId,
    );
    if (launchRecord?.["completionUrl"] === null) {
      throw new Error(
        `Manual run did not receive its execution capability: ${JSON.stringify(launchRecord)}`,
      );
    }
    await this.observe(async () => {
      const result = await this.requirePool().query<{ status: string }>(
        "select status from agent_executions where id = $1",
        [executionId],
      );
      return result.rows[0]?.status === "succeeded";
    }, "manual run completion");
    const [execution, acpRecords] = await Promise.all([
      this.requirePool().query<{
        status: string;
        daemon_id: string;
        daemon_agent_id: string;
      }>("select status, daemon_id, daemon_agent_id from agent_executions where id = $1", [
        executionId,
      ]),
      readJsonLines(this.acpRecordFile),
    ]);
    const row = execution.rows[0];
    const record = acpRecords.find((value) => value["executionId"] === executionId);
    if (!row || !record) {
      throw new Error(
        `Completed run evidence is incomplete: ${JSON.stringify({
          row,
          record,
        })}\n${this.failureArtifacts()}`,
      );
    }
    return {
      prompt: requiredString(record, "prompt").split("\nStructured output:")[0],
      output: requiredString(record, "output"),
      status: row.status,
      daemonId: requiredString({ daemonId: row.daemon_id }, "daemonId"),
      agentId: requiredString({ agentId: row.daemon_agent_id }, "agentId"),
    };
  }

  async enableAgentContinuation(realAgent = false): Promise<void> {
    if (realAgent) await this.installRealAgentConfiguration("codex");
    else await this.installProductionConfiguration();
    const result = await this.requirePool().query<{
      id: string;
      normalized_configuration: unknown;
    }>(
      `select r.id, r.normalized_configuration from project_configuration_revisions r
       join projects p on p.active_configuration_revision_id = r.id where p.id = $1`,
      [PROJECT_ID],
    );
    const row = result.rows[0];
    if (!row) throw new Error("Missing test configuration");
    const configuration = structuredClone(parseCompiledHubConfig(row.normalized_configuration));
    for (const environment of configuration.environments) {
      if (environment.kind !== "daemon") throw new Error("Expected daemon environment");
      environment.worktree = {
        mode: "branch-off",
        newBranch: "continuation-${{ paseo.execution.id }}",
      };
    }
    const trigger = configuration.triggers.find(
      (item) => item.name === (realAgent ? "finalize" : "e2e-discord"),
    )!;
    for (const step of trigger.steps)
      step.continuation = realAgent
        ? { mode: "key", key: "real-agent-continuation" }
        : { mode: "conversation" };
    await this.requirePool().query(
      "update project_configuration_revisions set normalized_configuration = $2 where id = $1",
      [row.id, configuration],
    );
  }

  async sessionEvidence(executionId: string) {
    const result = await this.requirePool().query<{
      data: { agentId: string; workspaceId: string; daemonId: string };
    }>(
      `select s.data from agent_sessions s join agent_executions e on e.agent_session_id = s.id where e.id = $1`,
      [executionId],
    );
    const session = result.rows[0]?.data;
    if (!session) throw new Error("Missing agent session");
    return session;
  }

  async sessionIsArchived(executionId: string): Promise<void> {
    await this.observe(async () => {
      const result = await this.requirePool().query<{ done: boolean }>(
        "select hub_action_completed_at is not null as done from agent_executions where id = $1",
        [executionId],
      );
      return result.rows[0]?.done === true;
    }, "session workspace archival");
  }

  async completedCapabilityRun(executionId: string) {
    await this.observe(async () => {
      const [result, outputs] = await Promise.all([
        this.requirePool().query<{ status: string }>(
          "select status from agent_executions where id = $1",
          [executionId],
        ),
        readJsonLines(this.outputFile),
      ]);
      return (
        result.rows[0]?.status === "succeeded" &&
        outputs.some((value) => value["agentExecutionId"] === executionId)
      );
    }, "capability reply and completion");
    const [records, outputs] = await Promise.all([
      readJsonLines(this.acpRecordFile),
      readJsonLines(this.outputFile),
    ]);
    const record = records.find((value) => value["executionId"] === executionId);
    const output = outputs.find((value) => value["agentExecutionId"] === executionId);
    if (!record || !output) throw new Error("Capability evidence is incomplete");
    return {
      reply: requiredString(asRecord(output["args"]), "content"),
      outputContext: output["outputContext"],
      replySucceeded: record["replySucceeded"] === true,
      duplicateRejected: record["duplicateRejected"] === true,
      secretCompletionEnvPresent: record["secretCompletionEnvPresent"] === true,
    };
  }

  requestForbiddenOperation() {
    return this.requireProxy().requestForbiddenOperation();
  }

  requestForbiddenSteer(agentId: string) {
    return this.requireProxy().requestForbiddenSteer(agentId);
  }

  async isUnrelatedAgentVisible(agentId: string): Promise<boolean> {
    const result = await this.requirePool().query(
      "select 1 from agent_executions where daemon_agent_id = $1",
      [agentId],
    );
    return result.rowCount !== 0;
  }

  relayEvidence() {
    const source = this.requireSource();
    const config = this.paseoConfig(source.paths.packagesRoot, source.paths.daemonHost);
    const relayOptions = Object.keys(config.daemon.relay).filter((key) => key !== "enabled");
    return {
      enabled: config.daemon.relay.enabled,
      configuredOptions: relayOptions,
    };
  }

  daemonAttemptedRelayConnection(): boolean {
    return this.source?.attemptedRelayConnection() ?? false;
  }

  async disconnect(): Promise<void> {
    await this.requireSource().disconnect();
  }

  async beginCredentialRun() {
    await rm(this.completionGate, { force: true });
    const run = await this.runManual("credential-restart", "recovery", "credential-restart");
    await this.observe(
      async () =>
        (await readJsonLines(this.acpRecordFile)).some(
          (record) => record["executionId"] === run.executionId,
        ),
      "credentialed agent to execute its prompt",
    );
    await this.observe(
      async () => (await this.persistedDaemonAgents(run.executionId))[0]?.lastStatus === "running",
      "credentialed agent to be running",
    );
    return run;
  }

  async restartHubWithRunningAgent(executionId: string, crash: boolean) {
    await this.restartHub(crash);
    await this.daemonIsConnected();
    await this.observe(
      async () => this.requireProxy().hasReplacementConnection(),
      "replacement Hub connection",
    );
    return this.sessionEvidence(executionId);
  }

  async credentialEvents() {
    return readJsonLines(`${this.outputFile}.authority`);
  }

  async credentialIsRevoked() {
    await this.observe(
      async () => (await this.credentialEvents()).some((event) => event["action"] === "revoke"),
      "credential revocation",
    );
  }

  async beginAmbiguousManualRun(): Promise<AmbiguousRunEvidence> {
    await rm(this.completionGate, { force: true });
    this.requireProxy().loseNextCreateResponse();
    const dispatch = await this.dispatchManualRun({
      trigger: "deploy",
      actor: "phase-five-operator",
      deliveryKey: "replayed-delivery",
      input: { service: "recovery" },
    });
    void this.waitForManualRun(dispatch).catch(() => undefined);
    await this.requireProxy().createResponseWasDropped();
    const executionId = await this.executionForManualRun(dispatch.providerEventReceiptId);
    return {
      providerEventReceiptId: dispatch.providerEventReceiptId,
      executionId,
      beforeRestart: await this.manualRunEvidence(dispatch.providerEventReceiptId),
    };
  }

  async recoverAmbiguousManualRun(executionId: string): Promise<void> {
    await this.restartHub();
    await this.observe(
      async () => this.requireProxy().hasReplacementConnection(),
      "daemon to reconnect to restarted Hub",
    );
    await this.daemonIsConnected();
    await this.observe(async () => {
      const row = await this.requirePool().query<{
        daemon_agent_id: string | null;
      }>("select daemon_agent_id from agent_executions where id = $1", [executionId]);
      return row.rows[0]?.daemon_agent_id !== null;
    }, "recovered execution association");
    await this.observe(
      async () => (await this.persistedDaemonAgents(executionId)).length === 1,
      "one persisted daemon-owned daemon agent",
    );
    await this.observe(async () => {
      const creation = this.requireProxy().creation(executionId);
      return this.requireProxy().createAttempts(executionId) === 2 && creation.hasCurrentState;
    }, "idempotent create retry with current state");
  }

  async allowRecoveredCompletion(): Promise<void> {
    await writeFile(this.completionGate, "recovered\n");
  }

  async beginDaemonRestartRun(): Promise<PublicManualRun> {
    await rm(this.completionGate, { force: true });
    const run = await this.runManual("daemon-restart-delivery", "daemon-restart", "restart");
    await this.observe(
      async () =>
        (await readJsonLines(this.acpRecordFile)).some(
          (record) => record["executionId"] === run.executionId,
        ),
      "owned agent to begin its in-flight prompt",
    );
    return run;
  }

  async restartDaemonAndRecover(executionId: string) {
    const proxy = this.requireProxy();
    const connectionsBefore = proxy.connectionCount();
    const createsBefore = proxy.createAttempts(executionId);
    await this.observe(
      async () => (await this.persistedDaemonAgents(executionId))[0]?.lastStatus === "running",
      "owned daemon agent to persist running state",
    );
    const beforeRestart = (await this.persistedDaemonAgents(executionId))[0];
    if (beforeRestart?.lastStatus !== "running")
      throw new Error("Owned daemon agent was not running immediately before restart");
    await this.requireSource().restart();
    await this.observe(
      async () => proxy.connectionCount() > connectionsBefore,
      "restarted daemon daemon to reconnect",
    );
    await this.daemonIsConnected();
    await this.observe(async () => {
      const execution = await this.requirePool().query<{ status: string }>(
        "select status from agent_executions where id = $1",
        [executionId],
      );
      return execution.rows[0]?.status === "failed";
    }, "interrupted execution to fail");

    const [association, persistedAgents, prompts] = await Promise.all([
      this.requirePool().query<{
        daemon_id: string;
        daemon_agent_id: string;
        status: string;
        result: unknown;
      }>("select daemon_id, daemon_agent_id, status, result from agent_executions where id = $1", [
        executionId,
      ]),
      this.persistedDaemonAgents(executionId),
      readJsonLines(this.acpRecordFile),
    ]);
    const row = association.rows[0];
    const persistedAgent = persistedAgents[0];
    if (!row || !persistedAgent) throw new Error("Daemon restart association is missing");
    return {
      persistedDaemonAgents: persistedAgents.length,
      executionAgentId: row.daemon_agent_id,
      persistedAgentId: persistedAgent.id,
      sessionDaemonId: (await this.sessionEvidence(executionId)).daemonId,
      associationDaemonId: row.daemon_id,
      createAttempts: proxy.createAttempts(executionId),
      promptAttempts: prompts.filter((prompt) => prompt["executionId"] === executionId).length,
      recoveryCreateAttempts: proxy.createAttempts(executionId) - createsBefore,
      statusImmediatelyBeforeRestart: beforeRestart.lastStatus,
      recoveredStatusAfterRestart: persistedAgent.lastStatus,
      executionStatus: row.status,
      executionResult: row.result,
    };
  }

  async replayEvidence(executionId: string, providerEventReceiptId: string) {
    const [result, delivery, persistedAgents] = await Promise.all([
      this.requirePool().query<{
        daemon_agent_id: string;
        daemon_id: string;
      }>("select daemon_agent_id, daemon_id from agent_executions where id = $1", [executionId]),
      this.manualRunEvidence(providerEventReceiptId),
      this.persistedDaemonAgents(executionId),
    ]);
    const row = result.rows[0];
    const persistedAgent = persistedAgents[0];
    if (!row || !persistedAgent) throw new Error("Replayed execution association is missing");
    const creation = this.requireProxy().creation(executionId);
    const association = await this.requirePool().query<{ count: number }>(
      "select count(*)::int as count from agent_executions where id = $1 and daemon_id is not null and daemon_agent_id is not null",
      [executionId],
    );
    return {
      deliveryReceipts: delivery.receipts,
      executions: delivery.executions,
      persistedDaemonAgents: persistedAgents.length,
      persistedAgentId: persistedAgent.id,
      sessionDaemonId: (await this.sessionEvidence(executionId)).daemonId,
      sessionMatchesAssociation:
        (await this.sessionEvidence(executionId)).daemonId === row.daemon_id &&
        (await this.sessionEvidence(executionId)).agentId === row.daemon_agent_id,
      executionAgentId: row.daemon_agent_id,
      persistedAssociations: association.rows[0]?.count ?? 0,
      createAttempts: this.requireProxy().createAttempts(executionId),
      recoveredAgentId: creation.agentId,
      recoveredCurrentState: creation.hasCurrentState,
    };
  }

  private async manualRunEvidence(providerEventReceiptId: string) {
    const [receipts, executions] = await Promise.all([
      this.requirePool().query<{ count: number }>(
        "select count(*)::int as count from provider_event_receipts where id = $1",
        [providerEventReceiptId],
      ),
      this.requirePool().query<{
        status: string;
        daemon_id: string | null;
        daemon_agent_id: string | null;
      }>(
        `select distinct ae.status, ae.daemon_id, ae.daemon_agent_id
         from agent_executions ae
         join workflow_step_runs steps on steps.agent_execution_id = ae.id
         join trigger_runs runs on runs.id = steps.trigger_run_id
         join provider_event_receipts receipts on receipts.id = runs.provider_event_receipt_id
         where receipts.id = $1`,
        [providerEventReceiptId],
      ),
    ]);
    const execution = executions.rows[0];
    if (!execution) throw new Error(`Manual run ${providerEventReceiptId} has no execution`);
    return {
      receipts: receipts.rows[0]?.count ?? 0,
      executions: executions.rows.length,
      status: execution.status,
      daemonId: execution.daemon_id,
      agentId: execution.daemon_agent_id,
    };
  }

  private async readStoredDaemonAgents(): Promise<LooseStoredAgent[]> {
    const agentsRoot = join(this.requireSource().paths.paseoHome, "agents");
    const files = await readdir(agentsRoot, { recursive: true }).catch(() => [] as string[]);
    const records = await Promise.all(
      files
        .filter((file) => file.endsWith(".json"))
        .map(async (file) => {
          const value: unknown = JSON.parse(await readFile(join(agentsRoot, file), "utf8"));
          return LooseStoredAgentSchema.safeParse(value).data;
        }),
    );
    return records.filter((record): record is LooseStoredAgent => record !== undefined);
  }

  private async persistedDaemonAgents(executionId: string) {
    const agentsRoot = join(this.requireSource().paths.paseoHome, "agents");
    const files = await readdir(agentsRoot, { recursive: true }).catch(() => []);
    const records = await Promise.all(
      files
        .filter((file) => file.endsWith(".json"))
        .map(async (file) => {
          const value: unknown = JSON.parse(await readFile(join(agentsRoot, file), "utf8"));
          return PersistedDaemonAgentSchema.safeParse(value).data;
        }),
    );
    return records.filter(
      (record) =>
        record !== undefined &&
        typeof record.config.mcpServers?.["hub"]?.url === "string" &&
        record.config.mcpServers["hub"].url.endsWith(`/agent-executions/${executionId}/mcp`),
    );
  }

  async stop(): Promise<ShutdownEvidence> {
    if (this.stopped)
      return {
        durationMs: 0,
        hubMs: 0,
        daemonMs: 0,
        ownedProcesses: [],
        leakedProcesses: [],
      };
    this.stopped = true;
    const startedAt = performance.now();
    const failures: unknown[] = [];
    const ownedProcesses = new Set<number>();
    const ownedProcessDescriptions: string[] = [];
    const hubMs = await this.stopOwnedChild(
      this.hub,
      ownedProcesses,
      ownedProcessDescriptions,
      failures,
    );
    const sourceStartedAt = performance.now();
    const sourceEvidence = await this.source?.stop().catch((error) => {
      failures.push(error);
      return undefined;
    });
    const daemonMs = Math.round(performance.now() - sourceStartedAt);
    for (const description of sourceEvidence?.ownedProcesses ?? []) {
      ownedProcessDescriptions.push(`daemon: ${description}`);
    }
    for (const pid of sourceEvidence?.leakedProcesses ?? []) ownedProcesses.add(pid);
    await this.stopOwnedChild(
      this.completionRunner,
      ownedProcesses,
      ownedProcessDescriptions,
      failures,
    );
    await this.attempt(() => this.proxy?.stop(), failures);
    await this.attempt(() => this.pool?.close(), failures);
    await this.attempt(() => this.postgres?.stop(), failures);
    if (this.root)
      await rm(this.root, { recursive: true, force: true }).catch((error) => failures.push(error));
    const leakedProcesses = [...ownedProcesses].filter(isProcessAlive);
    const evidence = {
      durationMs: Math.round(performance.now() - startedAt),
      hubMs,
      daemonMs,
      ownedProcesses: ownedProcessDescriptions,
      leakedProcesses,
    };
    process.stdout.write(`Hub E2E shutdown ${JSON.stringify(evidence)}\n`);
    if (leakedProcesses.length > 0)
      failures.push(new Error(`Hub E2E leaked owned processes: ${leakedProcesses.join(", ")}`));
    if (failures.length > 0) throw new AggregateError(failures, "Hub E2E cleanup failed");
    return evidence;
  }

  private async stopOwnedChild(
    child: ManagedChild | undefined,
    ownedProcesses: Set<number>,
    ownedProcessDescriptions: string[],
    failures: unknown[],
  ): Promise<number> {
    const startedAt = performance.now();
    try {
      const family = await processFamily(child?.process.pid);
      for (const pid of family) ownedProcesses.add(pid);
      ownedProcessDescriptions.push(
        ...(await describeProcesses(family)).map((description) => `${child?.name}: ${description}`),
      );
      await stopChild(child, family);
    } catch (error) {
      failures.push(error);
    }
    return Math.round(performance.now() - startedAt);
  }

  private async attempt(operation: () => Promise<unknown> | undefined, failures: unknown[]) {
    try {
      await operation();
    } catch (error) {
      failures.push(error);
    }
  }

  private async startResources(): Promise<void> {
    this.root = await mkdtemp(join(process.env["TMPDIR"] ?? "/tmp", "paseo-hub-e2e-"));
    this.workspace = join(this.root, "workspace");
    this.acpRecordFile = join(this.root, "acp-records.jsonl");
    this.outputFile = join(this.root, "hub-outputs.jsonl");
    this.machineKeyFile = join(this.root, "machine-api-key");
    this.completionGate = join(this.root, "allow-acp-completion");
    this.completionJobs = join(this.root, "completion-jobs");
    await Promise.all([
      mkdir(this.workspace),
      mkdir(this.completionJobs),
      writeFile(this.completionGate, "ready\n"),
    ]);
    await initializeGitWorkspace(this.workspace);
    const [hubPort, proxyPort, daemonPort] = await Promise.all([
      availablePort(),
      availablePort(),
      availablePort(),
    ]);
    this.hubPort = hubPort;
    this.hubOrigin = `http://127.0.0.1:${hubPort}`;
    this.daemonHost = `127.0.0.1:${daemonPort}`;
    this.postgres = await new PostgreSqlContainer("postgres:17-alpine").start();
    this.pool = await createPostgresQueryRuntime(this.postgres.getConnectionUri());
    this.proxy = await HubFaultProxy.start(this.hubOrigin, proxyPort);
    this.hub = await this.startHub();
    if (this.options.realAgent !== true) {
      this.completionRunner = await startChild({
        name: "completion-runner",
        command: process.execPath,
        args: [join(HUB_ROOT, "src/e2e/harness/completion-helper.mjs")],
        cwd: HUB_ROOT,
        root: this.root,
        env: {
          HUB_E2E_COMPLETION_JOBS: this.completionJobs,
          HUB_E2E_COMPLETE_GATE: this.completionGate,
        },
      });
    }
    await this.observe(
      async () => (await fetch(`${this.proxy!.origin}/health`).catch(() => undefined))?.ok === true,
      "Hub child to become healthy",
    );
    MACHINE_KEY = (await readFile(this.machineKeyFile, "utf8")).trim();
    // The production bundle names these connections, so they exist before the
    // first test installs it rather than only after the CLI deployment test.
    await this.seedCurrentProjectResources();
    this.source = await SourcePaseo.start({
      root: this.root,
      paseoHome: join(this.root, "paseo-home"),
      daemonHost: this.daemonHost,
      config: ({ packagesRoot, daemonHost }) => this.paseoConfig(packagesRoot, daemonHost),
    });
  }

  private async startHub(): Promise<ManagedChild> {
    return startChild({
      name: "hub",
      command: process.execPath,
      args: ["--import", "tsx", "src/e2e/harness/hub-child.ts"],
      cwd: HUB_ROOT,
      root: this.root,
      env: {
        NODE_ENV: "production",
        DATABASE_URL: this.requirePostgres().getConnectionUri(),
        PORT: String(this.hubPort),
        HUB_E2E_MACHINE_KEY_FILE: this.machineKeyFile,
        PASEO_HUB_APP_URL: this.requireProxy().origin,
        PASEO_HUB_AUTH_SECRET: "hub-e2e-browser-auth-secret-at-least-32-characters",
        PASEO_REGISTRATION_MODE: "open",
        PASEO_ORGANIZATION_CREATION: "open",
        PASEO_BOOTSTRAP_ORGANIZATION: "",
        PASEO_BOOTSTRAP_OWNER_EMAIL: "",
        PASEO_BOOTSTRAP_OWNER_PASSWORD: "",
        HUB_E2E_OUTPUT_FILE: this.outputFile,
      },
    });
  }

  private async restartHub(crash = false): Promise<void> {
    await stopChild(this.hub, undefined, crash ? "SIGKILL" : "SIGTERM");
    this.hub = await this.startHub();
    await this.observe(
      async () => (await fetch(`${this.proxy!.origin}/health`).catch(() => undefined))?.ok === true,
      "restarted Hub child to become healthy",
    );
    MACHINE_KEY = (await readFile(this.machineKeyFile, "utf8")).trim();
  }

  private paseoConfig(packagesRoot: string, daemonHost: string) {
    return {
      version: 1,
      daemon: {
        listen: daemonHost,
        relay: { enabled: false },
        mcp: { enabled: false, injectIntoAgents: false },
        cors: { allowedOrigins: [] },
      },
      ...(this.options.realAgent === true
        ? {}
        : {
            agents: {
              providers: {
                "hub-e2e": {
                  extends: "acp",
                  label: "Hub E2E",
                  command: [process.execPath, join(HUB_ROOT, "src/e2e/harness/acp-agent.mjs")],
                  env: {
                    NODE_OPTIONS: "",
                    HUB_E2E_ACP_SDK: join(
                      packagesRoot,
                      "node_modules/@agentclientprotocol/sdk/dist/acp.js",
                    ),
                    HUB_E2E_ACP_RECORD_FILE: this.acpRecordFile,
                    HUB_E2E_COMPLETE_GATE: this.completionGate,
                    HUB_E2E_COMPLETION_JOBS: this.completionJobs,
                    HUB_E2E_MCP_SDK: packagesRoot,
                  },
                },
              },
            },
          }),
      features: {
        dictation: { enabled: false },
        voiceMode: { enabled: false },
      },
    };
  }

  private async cli(args: string[]): Promise<Record<string, unknown>> {
    return this.requireSource().run(args);
  }

  private async dispatchManualRun(input: {
    trigger: string;
    actor: string;
    deliveryKey: string;
    input: unknown;
  }): Promise<DispatchedManualRun> {
    const response = await fetch(`${this.requireProxy().origin}/api/v1/manual-runs`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${MACHINE_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ projectSlug: PROJECT_SLUG, ...input }),
    });
    if (response.status !== 200) {
      throw new Error(
        `manual run dispatch returned HTTP ${response.status}: ${await response.text()}\n${this.failureArtifacts()}`,
      );
    }
    return DispatchedManualRunSchema.parse(await response.json());
  }

  private async executionForManualRun(providerEventReceiptId: string): Promise<string> {
    await this.observe(async () => {
      const row = await this.requirePool().query<{ id: string }>(
        `select distinct ae.id
         from agent_executions ae
         join workflow_step_runs steps on steps.agent_execution_id = ae.id
         join trigger_runs runs on runs.id = steps.trigger_run_id
         join provider_event_receipts receipts on receipts.id = runs.provider_event_receipt_id
         where runs.provider_event_receipt_id = $1`,
        [providerEventReceiptId],
      );
      return row.rows[0] !== undefined;
    }, "manual execution to persist");
    const row = await this.requirePool().query<{ id: string }>(
      `select distinct ae.id
       from agent_executions ae
       join workflow_step_runs steps on steps.agent_execution_id = ae.id
       join trigger_runs runs on runs.id = steps.trigger_run_id
       join provider_event_receipts receipts on receipts.id = runs.provider_event_receipt_id
       where runs.provider_event_receipt_id = $1`,
      [providerEventReceiptId],
    );
    return row.rows[0]!.id;
  }

  async executionForTestTriggerDelivery(deliveryId: string): Promise<string> {
    await this.observe(async () => {
      const row = await this.requirePool().query<{ id: string }>(
        `select distinct ae.id
         from agent_executions ae
         join workflow_step_runs steps on steps.agent_execution_id = ae.id
         join trigger_runs runs on runs.id = steps.trigger_run_id
         join provider_event_receipts receipts on receipts.id = runs.provider_event_receipt_id
         where receipts.delivery_id = $1`,
        [deliveryId],
      );
      return row.rows[0] !== undefined;
    }, "test trigger execution to persist");
    const row = await this.requirePool().query<{ id: string }>(
      `select distinct ae.id
       from agent_executions ae
       join workflow_step_runs steps on steps.agent_execution_id = ae.id
       join trigger_runs runs on runs.id = steps.trigger_run_id
       join provider_event_receipts receipts on receipts.id = runs.provider_event_receipt_id
       where receipts.delivery_id = $1`,
      [deliveryId],
    );
    return row.rows[0]!.id;
  }

  private async waitForManualRun(dispatch: DispatchedManualRun): Promise<PublicManualRun> {
    const executionId = await this.executionForManualRun(dispatch.providerEventReceiptId);
    await this.observe(async () => {
      const row = await this.requirePool().query<{
        daemon_agent_id: string | null;
      }>("select daemon_agent_id from agent_executions where id = $1", [executionId]);
      return row.rows[0]?.daemon_agent_id !== null;
    }, "manual execution association");
    const row = await this.requirePool().query<{
      daemon_agent_id: string | null;
    }>("select daemon_agent_id from agent_executions where id = $1", [executionId]);
    return {
      deliveryKey: dispatch.deliveryKey,
      providerEventReceiptId: dispatch.providerEventReceiptId,
      executionId,
      agentId: requiredString({ agentId: row.rows[0]?.daemon_agent_id }, "agentId"),
    };
  }

  private async outputIsPersisted(executionId: string): Promise<boolean> {
    return (await readJsonLines(this.acpRecordFile)).some(
      (record) => record["executionId"] === executionId,
    );
  }

  private async configurationRevisionCount(): Promise<number> {
    const result = await this.requirePool().query<{ count: number }>(
      "select count(*)::integer as count from project_configuration_revisions where project_id = $1",
      [PROJECT_ID],
    );
    return result.rows[0]?.count ?? 0;
  }

  private async seedCurrentProjectResources(): Promise<void> {
    await this.requirePool().query(
      `insert into slack_connections
         (id, organization_id, team_id, slug, team_name, bot_user_id, bot_access_token, scopes)
       values ('00000000-0000-4000-8000-0000000000c1', 'hub-e2e', 'paseo', 'paseo',
               'Paseo', 'UBOT', 'xoxb-test', '["app_mentions:read", "chat:write"]'::jsonb)
       on conflict (team_id) do nothing`,
    );
    await this.requirePool().query(
      `insert into discord_connections
         (id, organization_id, guild_id, slug, guild_name)
       values ('00000000-0000-4000-8000-0000000000c2', 'hub-e2e', 'paseo', 'paseo', 'Paseo')
       on conflict (guild_id) do nothing`,
    );
    await this.requirePool().query(
      `insert into github_connections
         (id, organization_id, installation_id, slug, account_id, account_login, account_type, status)
       values ('00000000-0000-4000-8000-0000000000c3', 'hub-e2e', 9001, 'getpaseo-github',
               'getpaseo', 'getpaseo', 'Organization', 'active')
       on conflict (installation_id) do nothing`,
    );
    await this.requirePool().query(
      `insert into github_repositories
         (organization_id, connection_id, repository_id, full_name, default_branch)
       values
         ('hub-e2e', '00000000-0000-4000-8000-0000000000c3', 9101, 'getpaseo/hub', 'main'),
         ('hub-e2e', '00000000-0000-4000-8000-0000000000c3', 9102, 'getpaseo/paseo', 'main')
       on conflict (connection_id, repository_id) do nothing`,
    );
  }

  private async waitForBundleProviders(
    files: readonly { path: string; content: string }[],
  ): Promise<void> {
    await this.observe(async () => {
      const response = await fetch(`${this.requireProxy().origin}/api/v1/configurations/validate`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${MACHINE_KEY}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ projectSlug: PROJECT_SLUG, files }),
      });
      if (response.ok) return true;
      const body = await response.text();
      const problem = ProblemSchema.safeParse(JSON.parse(body));
      if (
        response.status === 422 &&
        problem.success &&
        problem.data.issues?.some(
          ({ path, message }) =>
            path[0] === ".paseo/hub.yml" &&
            path[1] === "agents" &&
            path.at(-1) === "provider" &&
            /^Provider '.+' is not available$/u.test(message),
        )
      ) {
        return false;
      }
      throw new Error(`Bundle provider readiness returned HTTP ${response.status}: ${body}`);
    }, "source daemon provider snapshot to include every named bundle agent");
  }

  private async observe(
    check: () => Promise<boolean>,
    description: string,
    timeoutMs = 30_000,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise((done) => setTimeout(done, 100));
    }
    throw new Error(`Timed out waiting for ${description}\n${this.failureArtifacts()}`);
  }

  private failureArtifacts(): string {
    const processLogs = [this.hub, this.completionRunner]
      .filter((child): child is ManagedChild => child !== undefined)
      .map((child) => `${child.name} (${child.logFile}):\n${child.output.slice(-30).join("")}`)
      .join("\n");
    const daemon = (this.source?.daemonLog() ?? "not started")
      .split("\n")
      .filter((line) => /elicit|permission|mcp|agent_create|agent a|error|warn|denied/i.test(line))
      .slice(-40)
      .join("\n");
    return `${processLogs}\ndaemon:\n${daemon}\nproxy:\n${this.proxy?.evidence() ?? "not started"}`;
  }

  private requireProxy(): HubFaultProxy {
    if (!this.proxy) throw new Error("Hub fault proxy is unavailable");
    return this.proxy;
  }

  private requireSource(): SourcePaseo {
    if (!this.source) throw new Error("Source-built Paseo is unavailable");
    return this.source;
  }

  private requirePool(): DatabaseRuntime {
    if (!this.pool) throw new Error("Postgres is unavailable");
    return this.pool;
  }

  private requirePostgres(): StartedPostgreSqlContainer {
    if (!this.postgres) throw new Error("Postgres is unavailable");
    return this.postgres;
  }
}

function realAgentOptionsYaml(provider: RealAgentProvider): string[] {
  if (provider === "codex") {
    return [
      "          options:",
      "            approval_policy: never",
      "            sandbox_mode: read-only",
      "            web_search: disabled",
    ];
  }
  if (provider === "claude") {
    return [
      "          options:",
      "            disallowedTools: [Bash, Edit, Write, NotebookEdit, WebFetch, WebSearch]",
      "            sandbox:",
      "              enabled: true",
      "              failIfUnavailable: true",
    ];
  }
  return [
    "          options:",
    "            permission:",
    "              edit: deny",
    "              bash: deny",
    "              task: deny",
    "              webfetch: deny",
    "              websearch: deny",
  ];
}

function realAgentProcessPattern(provider: RealAgentProvider): RegExp {
  if (provider === "codex") return /(?:^|\/)codex(?:\s|$)/u;
  if (provider === "claude") return /(?:^|\/)claude(?:\s|$)/u;
  return /(?:^|\/)opencode(?:\s|$)/u;
}
async function initializeGitWorkspace(workspace: string): Promise<void> {
  await runCommand("git", ["init", "-q"], workspace, {});
  await writeFile(join(workspace, "README.md"), "phase five\n");
  await runCommand("git", ["add", "README.md"], workspace, {});
  await runCommand(
    "git",
    [
      "-c",
      "user.name=Hub E2E",
      "-c",
      "user.email=hub-e2e@example.invalid",
      "commit",
      "-qm",
      "fixture",
    ],
    workspace,
    {},
  );
}

async function startChild(input: {
  name: string;
  command: string;
  args: string[];
  cwd: string;
  root: string;
  env: NodeJS.ProcessEnv;
}): Promise<ManagedChild> {
  const logFile = join(input.root, `${input.name}.log`);
  const output: string[] = [];
  const child = spawn(input.command, input.args, {
    cwd: input.cwd,
    env: { ...process.env, ...input.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const record = (chunk: Buffer) => {
    const text = chunk.toString();
    output.push(text);
    void writeFile(logFile, output.join(""));
  };
  child.stdout?.on("data", record);
  child.stderr?.on("data", record);
  child.once("error", (error) => output.push(`${error.stack ?? error.message}\n`));
  return { name: input.name, process: child, logFile, output };
}

async function stopChild(
  child: ManagedChild | undefined,
  knownFamily?: number[],
  signal: "SIGTERM" | "SIGKILL" = "SIGTERM",
): Promise<void> {
  if (!child || child.process.exitCode !== null) return;
  const pid = child.process.pid;
  if (pid === undefined) throw new Error(`${child.name} has no process id`);
  const family = knownFamily ?? (await processFamily(pid));
  child.process.kill(signal);
  await withDiagnosticTimeout(
    new Promise<void>((done) => child.process.once("exit", () => done())),
    10_000,
    async () =>
      new Error(`${child.name} did not exit after ${signal}\n${await processDiagnostics(pid)}`),
  );
  await withDiagnosticTimeout(
    waitForProcessExit(family),
    10_000,
    async () =>
      new Error(
        `${child.name} descendants did not exit after their parent\n${(
          await describeProcesses(family)
        ).join("\n")}`,
      ),
  );
}

async function waitForProcessExit(pids: readonly number[]): Promise<void> {
  while (pids.some(isProcessAlive)) await new Promise((done) => setTimeout(done, 20));
}

async function withDiagnosticTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  failure: () => Promise<Error>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => void failure().then(reject), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function processFamily(rootPid: number | undefined): Promise<number[]> {
  if (rootPid === undefined) return [];
  const { stdout } = await exec("ps", ["-ax", "-o", "pid=,ppid="]);
  const children = new Map<number, number[]>();
  for (const line of stdout.split("\n")) {
    const [pidText, parentText] = line.trim().split(/\s+/u);
    const pid = Number(pidText);
    const parent = Number(parentText);
    if (!Number.isInteger(pid) || !Number.isInteger(parent)) continue;
    children.set(parent, [...(children.get(parent) ?? []), pid]);
  }
  const family: number[] = [];
  const visit = (pid: number) => {
    family.push(pid);
    for (const child of children.get(pid) ?? []) visit(child);
  };
  visit(rootPid);
  return family;
}

async function processDiagnostics(rootPid: number): Promise<string> {
  const family = new Set(await processFamily(rootPid));
  const { stdout } = await exec("ps", ["-ax", "-o", "pid=,ppid=,state=,etime=,command="]);
  return stdout
    .split("\n")
    .filter((line) => family.has(Number(line.trim().split(/\s+/u)[0])))
    .join("\n");
}

async function describeProcesses(pids: readonly number[]): Promise<string[]> {
  if (pids.length === 0) return [];
  const selected = new Set(pids);
  const { stdout } = await exec("ps", ["-ax", "-o", "pid=,ppid=,state=,etime=,command="]);
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => selected.has(Number(line.split(/\s+/u)[0])))
    .map(redactProcessDescription);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function redactProcessDescription(description: string): string {
  return description.replace(
    /(--(?:api-key|credential|password|secret|token))(=|\s+)\S+/giu,
    "$1$2<redacted>",
  );
}

export async function availablePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", done);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Could not reserve a local port");
  await new Promise<void>((done) => server.close(() => done()));
  return address.port;
}

async function readJsonLines(path: string): Promise<Record<string, unknown>[]> {
  const content = await readFile(path, "utf8").catch(() => "");
  return content
    .split("\n")
    .filter(Boolean)
    .map((line) => asRecord(JSON.parse(line)));
}

function asRecord(value: unknown): Record<string, unknown> {
  return z.record(z.string(), z.unknown()).parse(value);
}

function recordField(value: unknown): Record<string, unknown> | undefined {
  const parsed = z.record(z.string(), z.unknown()).safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function elicitationBlocks(value: unknown): Array<Record<string, unknown>> | undefined {
  const parsed = z.array(z.record(z.string(), z.unknown())).safeParse(value);
  if (!parsed.success) return undefined;
  return parsed.data.some((block) => block["block_id"] === "paseo_elicitation")
    ? parsed.data
    : undefined;
}

function requiredString(value: Record<string, unknown>, key: string): string {
  const field = value[key];
  if (typeof field !== "string") throw new Error(`Expected ${key} in ${JSON.stringify(value)}`);
  return field;
}

function assertStatus(response: Response, expected: number, action: string): void {
  if (response.status !== expected) {
    throw new Error(`${action} returned HTTP ${response.status}`);
  }
}
