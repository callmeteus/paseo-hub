import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";
import { buildAgentEnv } from "./lifecycle.js";

function intentWith(
  env?: Readonly<Record<string, string>>,
  github?: LaunchMachineIntent["github"],
): LaunchMachineIntent {
  return {
    ...(github === undefined ? {} : { github }),
    kind: "launch_machine",
    organizationId: "org-1",
    projectId: "project-1",
    triggerRunId: "run-1",
    triggerName: "deploy",
    environmentName: "daemon",
    environment: {
      kind: "daemon",
      daemonId: "daemon-1",
      authoredSlug: "daemon",
      cwd: "/workspace",
      ...(env === undefined ? {} : { env }),
    },
    prompt: "work",
    agent: { provider: "opencode", mode: "build" },
    allowOutputs: [],
    autoArchive: false,
    background: false,
    triggerContext: {},
    outputContext: {},
    configurationRevisionId: "revision-1",
    hubConfig: {},
  };
}

const execution = {
  executionId: "0f0e5d6c-7a8b-4c2d-9e1f-2a3b4c5d6e7f",
  completionToken: "scoped-token",
  publicBaseUrl: "https://hub.example.test",
};

describe("agent environment", () => {
  it("gives a background process the scoped door of its own execution", () => {
    const env = buildAgentEnv(intentWith(), {}, execution);
    assert.equal(env["PASEO_HUB_EXECUTION_ID"], execution.executionId);
    assert.equal(env["PASEO_HUB_EXECUTION_TOKEN"], "scoped-token");
    assert.equal(
      env["PASEO_HUB_EXECUTION_OUTPUTS_URL"],
      `https://hub.example.test/agent-executions/${execution.executionId}/outputs`,
    );
  });

  it("keeps an authored env from replacing the scoped door", () => {
    const env = buildAgentEnv(
      intentWith({
        PASEO_HUB_EXECUTION_TOKEN: "stale",
        PASEO_HUB_EXECUTION_OUTPUTS_URL: "https://stale.example.test/outputs",
      }),
      { PASEO_HUB_EXECUTION_ID: "stale" },
      execution,
    );
    assert.equal(env["PASEO_HUB_EXECUTION_ID"], execution.executionId);
    assert.equal(env["PASEO_HUB_EXECUTION_TOKEN"], "scoped-token");
    assert.equal(
      env["PASEO_HUB_EXECUTION_OUTPUTS_URL"],
      `https://hub.example.test/agent-executions/${execution.executionId}/outputs`,
    );
  });

  it("adds the GitHub token door only for a step that opted into renewal", () => {
    const github = {
      connection: "getpaseo-github",
      repositories: ["getpaseo/paseo"],
      permissions: { contents: "write" as const },
      durationMs: 60 * 60 * 1000,
    };
    assert.equal(
      buildAgentEnv(intentWith(undefined, github), {}, execution)["PASEO_HUB_GITHUB_TOKEN_URL"],
      undefined,
    );
    const env = buildAgentEnv(
      intentWith(undefined, { ...github, renew: true }),
      { PASEO_HUB_GITHUB_TOKEN_URL: "https://stale.example.test/token" },
      execution,
    );
    assert.equal(
      env["PASEO_HUB_GITHUB_TOKEN_URL"],
      `https://hub.example.test/agent-executions/${execution.executionId}/github-token`,
    );
  });
});
