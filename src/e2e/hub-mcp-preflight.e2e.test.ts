import assert from "node:assert/strict";
import { afterEach, beforeAll, beforeEach, describe, it } from "vitest";
import { z } from "zod";
import { HubE2E, type McpPreflightMode } from "./harness/index.js";
import { prebuildPaseoArtifacts, resolvePaseoWorktree } from "./harness/source-paseo.js";

const describeHubE2E = process.env["RUN_HUB_E2E"] === "1" ? describe : describe.skip;

function reason(value: string | null): Record<string, unknown> {
  assert.ok(value !== null, "MCP preflight failure reason is missing");
  const record = z.record(z.string(), z.unknown()).safeParse(JSON.parse(value));
  assert.ok(record.success, "MCP preflight failure reason is not an object");
  return record.data;
}

describeHubE2E("declared MCP servers against a source-built daemon", () => {
  let hub: HubE2E;

  beforeAll(async () => {
    await prebuildPaseoArtifacts(resolvePaseoWorktree());
  }, 600_000);

  beforeEach(async () => {
    hub = await HubE2E.start();
    await hub.connect();
    await hub.daemonIsConnected();
  }, 120_000);

  afterEach(async () => {
    const shutdown = await hub?.stop();
    assert.ok((shutdown?.durationMs ?? 0) < 10_000);
    assert.deepEqual(shutdown?.leakedProcesses ?? [], []);
  }, 120_000);

  async function failure(mode: McpPreflightMode, deliveryId: string) {
    await hub.installMcpPreflightConfiguration(mode);
    await hub.dispatchTestTrigger(deliveryId);
    const result = await hub.mcpPreflightFailure(deliveryId);
    assert.equal(result.agentId, null, "no agent may start when preflight fails");
    return result;
  }

  it("starts the agent after the daemon lists a declared stdio server", async () => {
    await hub.installMcpPreflightConfiguration("ready");
    const run = await hub.runCapabilityTrigger("mcp-ready");
    const completed = await hub.completedCapabilityRun(run.executionId);

    assert.equal(completed.replySucceeded, true);
    assert.equal(completed.reply, "phase-five:mcp-capability");
  }, 120_000);

  it("refuses to start and tells the thread when a required tool is absent", async () => {
    const result = await failure("missing-tool", "mcp-missing-tool");

    assert.deepEqual(reason(result.failureReason), {
      error: "mcp_preflight",
      server: "local",
      kind: "missing_tools",
      missingTools: ["beta"],
    });
    assert.match(result.notice ?? "", /tool server `local` is missing the tools `beta`/u);
  }, 120_000);

  it("creates an OpenCode agent and withholds the denied tool", async () => {
    await hub.installDeniedToolsConfiguration();
    await hub.dispatchTestTrigger("denied-tools");
    const result = await hub.deniedToolsSession("denied-tools");

    assert.equal(result.providerOptions?.["disallowedTools"], undefined);
    assert.deepEqual(result.deniedTools, ["local_beta"]);
    assert.ok(result.sessionId.length > 0);
    assert.match(result.log, /OpenCode session denied tools/u);
    assert.match(result.log, /local_beta/u);
  }, 180_000);

  it("refuses to start and tells the thread when the server does not start", async () => {
    const result = await failure("unreachable", "mcp-unreachable");

    assert.deepEqual(reason(result.failureReason), {
      error: "mcp_preflight",
      server: "broken",
      kind: "unreachable",
    });
    assert.match(result.notice ?? "", /tool server `broken` did not respond/u);
  }, 120_000);
});
