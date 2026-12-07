import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "vitest";
import {
  APPROVER_PLUGINS_ENVIRONMENT_VARIABLE,
  APPROVER_PLUGINS_FILE_ENVIRONMENT_VARIABLE,
  ApproverPluginConfigurationError,
  loadConfiguredApproverPlugins,
  lookupApproverIds,
  resetApproverPluginsForTests,
} from "./plugins.js";

describe("approver plugin configuration", () => {
  afterEach(() => {
    resetApproverPluginsForTests();
  });

  it("loads a module from a file and resolves ids for the click platform", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "hub-approver-plugin-"));
    try {
      const modulePath = path.join(directory, "plugin.mjs");
      await writeFile(
        modulePath,
        `export async function resolve(argument, context) {
          if (argument === "admins" && context.provider === "telegram") return ["42"];
          return [];
        }
        `,
        "utf8",
      );
      const file = path.join(directory, "plugins.json");
      await writeFile(
        file,
        JSON.stringify({ plugins: [{ name: "example-group", module: modulePath }] }),
        "utf8",
      );
      await loadConfiguredApproverPlugins({
        [APPROVER_PLUGINS_FILE_ENVIRONMENT_VARIABLE]: file,
      });
      assert.deepEqual(
        await lookupApproverIds("example-group", "admins", { provider: "telegram" }),
        { ok: true, ids: ["42"] },
      );
      assert.deepEqual(await lookupApproverIds("example-group", "admins", { provider: "slack" }), {
        ok: true,
        ids: [],
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("rejects a document that sets both sources, invalid JSON, or a module without resolve", async () => {
    await assert.rejects(
      () =>
        loadConfiguredApproverPlugins({
          [APPROVER_PLUGINS_ENVIRONMENT_VARIABLE]: "{}",
          [APPROVER_PLUGINS_FILE_ENVIRONMENT_VARIABLE]: "/tmp/plugins.json",
        }),
      ApproverPluginConfigurationError,
    );
    await assert.rejects(
      () =>
        loadConfiguredApproverPlugins({
          [APPROVER_PLUGINS_ENVIRONMENT_VARIABLE]: "{",
        }),
      /approver plugin JSON is invalid/u,
    );

    const directory = await mkdtemp(path.join(tmpdir(), "hub-approver-plugin-bad-"));
    try {
      const modulePath = path.join(directory, "plugin.mjs");
      await writeFile(modulePath, "export const name = 'example-group';\n", "utf8");
      await assert.rejects(
        () =>
          loadConfiguredApproverPlugins({
            [APPROVER_PLUGINS_ENVIRONMENT_VARIABLE]: JSON.stringify({
              plugins: [{ name: "example-group", module: modulePath }],
            }),
          }),
        /must export resolve/u,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
