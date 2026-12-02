import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { OperationAuthenticator } from "../auth/operation-auth.js";
import { collectAutomationSnapshot } from "../automation-sync/snapshot.js";
import { createMemoryDatabase } from "../db/memory.js";
import type { Database } from "../db/types.js";
import { createDatabasePublicOperationRepository } from "../public-operations/database-adapter.js";
import { createPublicOperations } from "../public-operations/index.js";
import { acceptingAgentValidator } from "../test-utils/agent-validator.js";
import { enrollTestDaemon } from "../test-utils/project-configuration.js";
import { createTriggerPublicCapability } from "../triggers/public-operations.js";
import { OrganizationTriggerStore } from "../triggers/store.js";
import { createPublicApi, ProblemSchema, TriggerListSchema } from "./index.js";

const ORGANIZATION_ID = "org";
const TRIGGER_NAME = "deploy";
const TRIGGER_YAML = `name: ${TRIGGER_NAME}
enabled: true
on:
  manual.run: {}
run:
  target: { daemon: daemon-10000000, cwd: /workspace }
  agent: { provider: codex, mode: full-access }
  prompt: Handle it
`;

describe("public trigger deletion", () => {
  it("removes the trigger from the list and from the next automation snapshot", async () => {
    const harness = await triggerHarness();

    const deleted = await harness.api.handle(deleteRequest(TRIGGER_NAME));

    assert.equal(deleted.status, 200);
    assert.deepEqual(await deleted.json(), { name: TRIGGER_NAME, deleted: true });
    assert.deepEqual(await listTriggerNames(harness.api), []);
    assert.deepEqual(await snapshotTriggerPaths(harness.database), []);
  });

  it("returns 404 for a trigger name that does not exist", async () => {
    const harness = await triggerHarness();

    const missing = await harness.api.handle(deleteRequest("missing"));

    assert.equal(missing.status, 404);
    assert.equal(ProblemSchema.parse(await missing.json()).code, "trigger_not_found");
    assert.deepEqual(await listTriggerNames(harness.api), [TRIGGER_NAME]);
  });

  it("refuses to delete without the install scope", async () => {
    const harness = await triggerHarness({ authorized: false });

    const denied = await harness.api.handle(deleteRequest(TRIGGER_NAME));

    assert.equal(denied.status, 403);
    assert.equal(ProblemSchema.parse(await denied.json()).code, "insufficient_scope");
    assert.deepEqual(
      (await harness.database.listOrganizationTriggers(ORGANIZATION_ID)).map(({ name }) => name),
      [TRIGGER_NAME],
    );
  });
});

interface TriggerHarness {
  api: ReturnType<typeof createPublicApi>;
  database: Database;
}

async function triggerHarness({ authorized = true } = {}): Promise<TriggerHarness> {
  const database = createMemoryDatabase({ organizationIds: [ORGANIZATION_ID] });
  await enrollTestDaemon(database, ORGANIZATION_ID);
  await new OrganizationTriggerStore(database, ORGANIZATION_ID, acceptingAgentValidator()).save({
    yaml: TRIGGER_YAML,
    userId: null,
  });
  const operations = createPublicOperations(createDatabasePublicOperationRepository(database), {
    triggerForOrganization: createTriggerPublicCapability(database, acceptingAgentValidator()),
    configurationForProject: () => {
      throw new Error("configuration is not part of this test");
    },
    validateBundleForOrganization: () => Promise.resolve({ valid: true }),
    dispatchManualEvent: () => Promise.resolve(undefined),
  });
  const authenticator: OperationAuthenticator = {
    authorize(_request, requiredScope) {
      return Promise.resolve(
        authorized
          ? {
              status: "authorized" as const,
              access: {
                kind: "apiKey" as const,
                credentialId: "key-1",
                organizationId: ORGANIZATION_ID,
                scopes: [requiredScope],
              },
            }
          : { status: "forbidden" as const },
      );
    },
  };
  const api = createPublicApi({ status: "enabled", authenticator }, operations);
  return { api, database };
}

function deleteRequest(name: string): Request {
  return new Request(`https://hub.test/api/v1/triggers/${name}`, {
    method: "DELETE",
    headers: { authorization: "Bearer valid" },
  });
}

async function listTriggerNames(api: ReturnType<typeof createPublicApi>): Promise<string[]> {
  const response = await api.handle(
    new Request("https://hub.test/api/v1/triggers", {
      headers: { authorization: "Bearer valid" },
    }),
  );
  return TriggerListSchema.parse(await response.json()).triggers.map(({ name }) => name);
}

async function snapshotTriggerPaths(database: Database): Promise<string[]> {
  const files = await collectAutomationSnapshot(
    database,
    ORGANIZATION_ID,
    "packages/kevin/.paseo/automations",
  );
  return files.map(({ path }) => path);
}
