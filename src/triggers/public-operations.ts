import type { Database } from "../db/types.js";
import type { PublicOperationCapabilities } from "../public-operations/types.js";
import type { DaemonAgentConfigurationValidator } from "../configuration/store.js";
import { OrganizationTriggerStore } from "./store.js";

/**
 * The organization trigger surface the public API exposes.
 *
 * The dashboard and the public API share the same store: an operation here has exactly the
 * effect the equivalent dashboard action has, including the archive of a removed trigger's
 * runtime and its absence from the next automation git snapshot.
 *
 * @param database - Hub database
 * @param agentValidator - The daemon that answers for an authored agent
 * @returns A capability factory keyed by organization
 */
export function createTriggerPublicCapability(
  database: Database,
  agentValidator: DaemonAgentConfigurationValidator,
): NonNullable<PublicOperationCapabilities["triggerForOrganization"]> {
  return (organizationId) => {
    const store = new OrganizationTriggerStore(database, organizationId, agentValidator);
    return {
      async list() {
        return Promise.all(
          (await store.list()).map(async (trigger) => ({
            id: trigger.id,
            name: trigger.name,
            enabled: trigger.enabled,
            format: trigger.format,
            yaml: (await store.activeRevision(trigger)).yaml,
          })),
        );
      },
      async validate(yaml) {
        const prepared = await store.validate(yaml);
        return { name: prepared.compiled.authored.name };
      },
      async install(input) {
        const prepared = await store.validate(input.yaml);
        const existing = (await store.list()).find(
          ({ name }) => name === prepared.compiled.authored.name,
        );
        const trigger = await store.save({
          ...(existing === undefined ? {} : { triggerId: existing.id }),
          yaml: input.yaml,
          userId: null,
          sourceEvidence: {
            kind: credentialEvidenceKind(input.credentialKind),
            credentialId: input.credentialId,
            authoredFormat: "self_contained_trigger_v1",
          },
        });
        const revision = await store.activeRevision(trigger);
        return {
          triggerId: trigger.id,
          name: trigger.name,
          revisionId: revision.id,
          version: revision.version,
        };
      },
      async remove(name) {
        const existing = (await store.list()).find((trigger) => trigger.name === name);
        if (existing === undefined) return undefined;
        await store.remove(existing.id);
        return { name: existing.name };
      },
    };
  };
}

/**
 * Names who saved a trigger, for the revision evidence.
 *
 * @param kind - Credential that called the public install operation
 * @returns Evidence kind stored on the revision
 */
function credentialEvidenceKind(kind: "apiKey" | "cliCredential" | "daemon"): string {
  if (kind === "apiKey") {
    return "api-key";
  }
  if (kind === "daemon") {
    return "daemon";
  }
  return "cli-credential";
}
