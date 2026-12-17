import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type { CompiledGitHubAuthority } from "../config/github-authority.js";
import {
  parseConnectionTemplate,
  resolveConnectionTemplate,
} from "../config/connection-template.js";
import type {
  ConnectionResolver,
  ConnectionResolutionContext,
  ConnectionTokenLease,
} from "../config/connections.js";
import type { Database } from "../db/types.js";
import type { GitHubAuthorityRegistration } from "../providers/registration.js";
import { reportFailure } from "../failures/index.js";
import type { ExecutionCredentialLease, ExecutionGitHubGrant } from "./internal/store.js";
export { ExecutionAuthorityRepository } from "./internal/store.js";
export type {
  ExecutionAuthorityStore,
  ExecutionAuthorityRecord,
  ExecutionCredentialLease,
  ExecutionGitHubGrant,
} from "./internal/store.js";

const TOKEN_REVOCATION_TIMEOUT_MS = 10_000;
const REVOCATION_RETRY_BASE_DELAY_MS = 1_000;
/** A renewal request reuses the newest step token while it has at least this long left. */
const GITHUB_RENEWAL_MARGIN_MS = 10 * 60 * 1000;

/**
 * Git credential helper used when the step `github` block sets `renew: true`.
 *
 * The agent environment is fixed at spawn, so renewal is pulled: on `get`, the helper asks
 * the execution-scoped Hub door for the current token with the execution completion token.
 * Any failure falls back to `gh auth git-credential`, which serves the spawn-time GH_TOKEN,
 * so the helper can never do worse than the non-renewing one. POSIX sh and curl only.
 */
export const GITHUB_RENEWING_CREDENTIAL_HELPER =
  '!f() { if [ "$1" = get ] && t=$(curl -fsS --max-time 10 -X POST -H "Authorization: Bearer $PASEO_HUB_EXECUTION_TOKEN" -H "Accept: text/plain" "$PASEO_HUB_GITHUB_TOKEN_URL") && [ -n "$t" ]; then cat >/dev/null; printf \'username=x-access-token\\npassword=%s\\n\' "$t"; else gh auth git-credential "$@"; fi; }; f';

export interface ExecutionAuthorityClock {
  now(): number;
  schedule(callback: () => Promise<void>, delayMs: number, options?: { ref?: boolean }): () => void;
}
const systemClock: ExecutionAuthorityClock = {
  now: Date.now,
  schedule(callback, delayMs) {
    const timer = setTimeout(() => void callback(), delayMs);
    timer.unref();
    return () => clearTimeout(timer);
  },
};
export interface ExecutionAuthorityMaterialization {
  executionId: string;
  projectId: string;
  triggerContext: unknown;
  env?: Readonly<Record<string, string>> | undefined;
  github?: CompiledGitHubAuthority | undefined;
}
export interface MaterializedExecutionAuthority {
  env: Record<string, string>;
}
export type GitHubTokenRenewal =
  | { status: "issued"; token: string; expiresAt: number }
  /** The step has no `github` block. */
  | { status: "not_configured" }
  /** The step has a `github` block without `renew: true`. */
  | { status: "renewal_disabled" }
  | { status: "execution_inactive" }
  | { status: "unavailable" };
export interface ExecutionAuthority {
  materialize(input: ExecutionAuthorityMaterialization): Promise<MaterializedExecutionAuthority>;
  /**
   * Returns a GitHub token for a running execution whose step opted into `renew`. It mints
   * exactly the materialized grant and registers the token as a lease of the execution.
   */
  renewGitHubToken(executionId: string): Promise<GitHubTokenRenewal>;
  canResume(input: ExecutionAuthorityMaterialization): Promise<boolean>;
  recover(): Promise<void>;
  onExecutionTerminal(executionId: string): Promise<void>;
  resourceCounts(): ExecutionAuthorityResourceCounts;
  stop(): Promise<void>;
}
export interface ExecutionAuthorityResourceCounts {
  executionStates: number;
  leases: number;
  pendingMaterializations: number;
}
export interface CreateExecutionAuthorityOptions {
  database: Pick<
    Database,
    | "executionAuthority"
    | "withAdvisoryLock"
    | "findAgentExecutionById"
    | "listAgentSessionExecutions"
  >;
  connectionsForProject: (projectId: string) => ConnectionResolver;
  githubAuthority?: GitHubAuthorityRegistration | undefined;
  clock?: ExecutionAuthorityClock | undefined;
  isExecutionActive: (executionId: string) => Promise<boolean>;
  logger?: Pick<Logger, "warn" | "error">;
}

/** Owns issuance, durable lease recovery, and revocation independently of Hub process lifetime. */
export function createExecutionAuthority(
  options: CreateExecutionAuthorityOptions,
): ExecutionAuthority {
  const clock = options.clock ?? systemClock;
  const store = options.database.executionAuthority;
  const timers = new Map<string, { executionId: string; cancel: () => void }>();
  const pending = new Map<string, { count: number; terminal: boolean }>();
  let stopped = false;

  async function materialize(
    input: ExecutionAuthorityMaterialization,
  ): Promise<MaterializedExecutionAuthority> {
    if (stopped) throw authorityStoppedError();
    const state = pending.get(input.executionId) ?? { count: 0, terminal: false };
    state.count++;
    pending.set(input.executionId, state);
    const ownedLeases: string[] = [];
    const assertActive = async () => {
      if (stopped) throw authorityStoppedError();
      if (
        state.terminal ||
        !(await options.isExecutionActive(input.executionId)) ||
        state.terminal
      ) {
        throw terminalExecutionError(input.executionId);
      }
      if (stopped) throw authorityStoppedError();
    };
    try {
      await assertActive();
      const existing = await store.read(input.executionId);
      if (existing) {
        if (!(await canResume(input)))
          throw authorityError(
            "execution_credentials_unavailable",
            "Execution credentials are no longer available",
          );
        await assertActive();
        if (existing.github?.renew !== true) return { env: existing.env };
        // A fresh agent process can start with a current token instead of the spawn-time one.
        const renewed = await renewGitHubToken(input.executionId);
        if (renewed.status === "execution_inactive")
          throw terminalExecutionError(input.executionId);
        if (renewed.status !== "issued")
          throw authorityError(
            "execution_credentials_unavailable",
            "Execution credentials are no longer available",
          );
        return { env: { ...existing.env, GH_TOKEN: renewed.token } };
      }
      const register = async (
        credential: ConnectionTokenLease,
        durationMs?: number,
        source?: ExecutionCredentialLease["source"],
      ) => {
        const lease: ExecutionCredentialLease = {
          id: randomUUID(),
          executionId: input.executionId,
          ...credential,
          ...(source === undefined ? {} : { source }),
          deadlineAt: Math.min(
            credential.expiresAt,
            durationMs === undefined ? credential.expiresAt : clock.now() + durationMs,
          ),
          revoking: false,
          attempts: 0,
          nextAttemptAt: 0,
        };
        // Registration completes durably before a token can enter an agent environment.
        try {
          await store.saveLease(lease);
        } catch (error) {
          await revokeToken(lease);
          throw error;
        }
        ownedLeases.push(lease.id);
        schedule(lease);
        if (state.terminal || stopped) {
          await release(lease, true);
          throw stopped ? authorityStoppedError() : terminalExecutionError(input.executionId);
        }
      };
      const context: ConnectionResolutionContext = {
        executionId: input.executionId,
        registerToken: register,
      };
      const resolver = options.connectionsForProject(input.projectId);
      const resolved = new Map<string, Promise<string>>();
      const env = Object.fromEntries(
        await Promise.all(
          Object.entries(input.env ?? {}).map(
            async ([key, value]): Promise<[string, string]> => [
              key,
              await resolveConnectionTemplate(
                value,
                (slug, name, resolutionContext) => {
                  const reference = `${slug}:${name}`;
                  let result = resolved.get(reference);
                  if (!result) {
                    result = Promise.resolve(resolver(slug, name, resolutionContext));
                    resolved.set(reference, result);
                  }
                  return result;
                },
                context,
                `step env.${key}`,
              ),
            ],
          ),
        ),
      );
      let grant: ExecutionGitHubGrant | undefined;
      if (input.github) {
        if (!options.githubAuthority)
          throw authorityError(
            "github_authority_unavailable",
            "GitHub step authority is unavailable",
          );
        // Renewal re-mints this resolved grant, never a re-evaluation of the trigger.
        grant = {
          projectId: input.projectId,
          connection: input.github.connection,
          repositories: [...repositoriesForAuthority(input.github, input.triggerContext)],
          permissions: { ...input.github.permissions },
          durationMs: input.github.durationMs,
          renew: input.github.renew === true,
        };
        const github = await options.githubAuthority.mint({
          projectId: grant.projectId,
          connectionSlug: grant.connection,
          repositories: grant.repositories,
          permissions: grant.permissions,
        });
        await register(
          { provider: "github", token: github.token, expiresAt: github.expiresAt },
          grant.durationMs,
          "step_github",
        );
        Object.assign(
          env,
          githubEnvironment(github.botUserId, github.botLogin, github.token, grant.renew),
        );
      }
      await assertActive();
      // A concurrent launch may have won. Keep its environment and revoke only our unused tokens.
      const committed = await store.commit({
        executionId: input.executionId,
        env,
        leaseIds: ownedLeases,
        ...(grant === undefined ? {} : { github: grant }),
      });
      const unused = ownedLeases.filter((id) => !committed.leaseIds.includes(id));
      await releaseOwned(input.executionId, unused);
      await assertActive();
      return { env: committed.env };
    } catch (error) {
      const committed = await store.read(input.executionId);
      if (state.terminal || !(await options.isExecutionActive(input.executionId))) {
        await onExecutionTerminal(input.executionId);
      } else {
        // A stopped worker must preserve credentials already committed for delivery.
        await releaseOwned(
          input.executionId,
          ownedLeases.filter((id) => !committed?.leaseIds.includes(id)),
        );
      }
      throw error;
    } finally {
      state.count--;
      if (state.count === 0) pending.delete(input.executionId);
    }
  }

  async function releaseOwned(executionId: string, ids: string[]) {
    const leases = await store.leases(executionId);
    await Promise.all(
      leases.filter((lease) => ids.includes(lease.id)).map((lease) => release(lease, true)),
    );
  }

  async function canResume(input: ExecutionAuthorityMaterialization): Promise<boolean> {
    if (
      input.github === undefined &&
      !Object.values(input.env ?? {}).some((value) => parseConnectionTemplate(value).length > 0)
    )
      return true;
    if (stopped) return false;
    const record = await store.read(input.executionId);
    if (!record) return false;
    const leases = await store.leases(input.executionId);
    const renewable = record.github?.renew === true;
    const valid = record.leaseIds.every((id) => {
      const lease = leases.find((item) => item.id === id);
      // A renewing step outlives its spawn-time token; the helper pulls a current one.
      if (renewable && (lease === undefined || lease.source === "step_github")) return true;
      return lease !== undefined && !lease.revoking && lease.deadlineAt > clock.now();
    });
    if (valid) for (const lease of leases) schedule(lease);
    return valid;
  }

  async function authorityIsInUse(executionId: string): Promise<boolean> {
    if (await options.isExecutionActive(executionId)) return true;
    const execution = await options.database.findAgentExecutionById(executionId);
    if (!execution?.agentSessionId) return false;
    const requests = await options.database.listAgentSessionExecutions(execution.agentSessionId);
    return requests.some(
      (request) => request.status === "spawning" || request.status === "running",
    );
  }

  async function recover(): Promise<void> {
    for (const executionId of await store.executions()) {
      if (stopped) return;
      if (!(await authorityIsInUse(executionId))) await onExecutionTerminal(executionId);
    }
    for (const lease of await store.leases()) {
      if (stopped) return;
      if (!(await authorityIsInUse(lease.executionId))) {
        await store.remove(lease.executionId);
        await release(lease, true);
      } else if (lease.revoking || lease.deadlineAt <= clock.now()) {
        await release(lease);
      } else {
        schedule(lease);
      }
    }
  }

  async function renewGitHubToken(executionId: string): Promise<GitHubTokenRenewal> {
    if (stopped) return { status: "unavailable" };
    let terminalLease: ExecutionCredentialLease | undefined;
    const isActive = async () =>
      !stopped &&
      pending.get(executionId)?.terminal !== true &&
      (await options.isExecutionActive(executionId));
    const result = await options.database.withAdvisoryLock(
      `execution-github-renewal:${executionId}`,
      async (): Promise<GitHubTokenRenewal> => {
        if (!(await isActive())) return { status: "execution_inactive" };
        const record = await store.read(executionId);
        if (record?.github === undefined) return { status: "not_configured" };
        const grant = record.github;
        if (!grant.renew) return { status: "renewal_disabled" };
        if (!options.githubAuthority) return { status: "unavailable" };
        const now = clock.now();
        const newest = (await store.leases(executionId))
          .filter((lease) => lease.source === "step_github" && !lease.revoking)
          .sort((left, right) => right.deadlineAt - left.deadlineAt)[0];
        // A step whose duration is shorter than the margin would mint on every Git call.
        const margin = Math.min(GITHUB_RENEWAL_MARGIN_MS, grant.durationMs / 2);
        if (newest !== undefined && newest.deadlineAt - now > margin) {
          return { status: "issued", token: newest.token, expiresAt: newest.deadlineAt };
        }
        const github = await options.githubAuthority.mint({
          projectId: grant.projectId,
          connectionSlug: grant.connection,
          repositories: grant.repositories,
          permissions: grant.permissions,
        });
        const lease: ExecutionCredentialLease = {
          id: randomUUID(),
          executionId,
          provider: "github",
          token: github.token,
          expiresAt: github.expiresAt,
          deadlineAt: Math.min(github.expiresAt, clock.now() + grant.durationMs),
          revoking: false,
          attempts: 0,
          nextAttemptAt: 0,
          source: "step_github",
        };
        // Registration completes durably before the token leaves the Hub.
        try {
          await store.saveLease(lease);
        } catch (error) {
          await revokeToken(lease);
          throw error;
        }
        schedule(lease);
        if (!(await isActive())) {
          terminalLease = lease;
          return { status: "execution_inactive" };
        }
        return { status: "issued", token: lease.token, expiresAt: lease.deadlineAt };
      },
    );
    // Revocation takes its own lock; do not hold the renewal lock across it.
    if (terminalLease !== undefined) await release(terminalLease, true);
    return result;
  }

  async function onExecutionTerminal(executionId: string): Promise<void> {
    const state = pending.get(executionId);
    if (state) state.terminal = true;
    await store.remove(executionId);
    await Promise.all((await store.leases(executionId)).map((lease) => release(lease, true)));
  }

  function cancelTimer(id: string) {
    timers.get(id)?.cancel();
    timers.delete(id);
  }

  function schedule(lease: ExecutionCredentialLease, databaseRetry = false) {
    cancelTimer(lease.id);
    if (stopped) return;
    let at = lease.revoking ? Math.min(lease.nextAttemptAt, lease.expiresAt) : lease.deadlineAt;
    if (databaseRetry) at = clock.now() + REVOCATION_RETRY_BASE_DELAY_MS;
    const cancel = clock.schedule(
      async () => {
        timers.delete(lease.id);
        try {
          await release(lease);
        } catch (error) {
          reportFailure(
            error,
            {
              operation: "execution-authority.token.revoke",
              component: "execution-authority",
              executionId: lease.executionId,
            },
            options.logger ? { logger: options.logger } : {},
          );
          // A database outage must not discard the wakeup; durable state remains authoritative.
          schedule(lease, true);
        }
      },
      Math.max(0, at - clock.now()),
    );
    timers.set(lease.id, { executionId: lease.executionId, cancel });
  }

  async function release(observed: ExecutionCredentialLease, requested = false): Promise<void> {
    await options.database.withAdvisoryLock(`execution-credential:${observed.id}`, async () => {
      const lease = (await store.leases(observed.executionId)).find(
        (item) => item.id === observed.id,
      );
      if (!lease) {
        cancelTimer(observed.id);
        return;
      }
      if (!requested && !lease.revoking && lease.deadlineAt > clock.now()) {
        schedule(lease);
        return;
      }
      lease.revoking = true;
      // Persist intent before the external call; a replacement worker can finish it.
      await store.saveLease(lease);
      if (lease.expiresAt <= clock.now()) {
        await store.removeLease(lease.id);
        cancelTimer(lease.id);
        return;
      }
      if (lease.nextAttemptAt > clock.now()) {
        schedule(lease);
        return;
      }
      lease.attempts++;
      if (await revokeToken(lease)) {
        await store.removeLease(lease.id);
        cancelTimer(lease.id);
      } else {
        lease.nextAttemptAt = Math.min(
          lease.expiresAt,
          clock.now() + REVOCATION_RETRY_BASE_DELAY_MS * 2 ** Math.min(lease.attempts - 1, 10),
        );
        await store.saveLease(lease);
        schedule(lease);
      }
    });
  }

  async function revokeToken(lease: ExecutionCredentialLease): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.resolve().then(() => {
          if (!options.githubAuthority)
            throw new Error("GitHub credential revocation is unavailable");
          return options.githubAuthority.revoke(lease.token);
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("token revocation timed out")),
            TOKEN_REVOCATION_TIMEOUT_MS,
          );
        }),
      ]);
      return true;
    } catch (error) {
      reportFailure(
        error,
        {
          operation: "execution-authority.token.revoke",
          component: "execution-authority",
          executionId: lease.executionId,
        },
        {
          kind: "upstreamUnavailable",
          diagnostic: { attempt: lease.attempts },
          ...(options.logger ? { logger: options.logger } : {}),
        },
      );
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    materialize,
    renewGitHubToken,
    canResume,
    recover,
    onExecutionTerminal,
    resourceCounts: () => ({
      executionStates: new Set([
        ...pending.keys(),
        ...[...timers.values()].map((timer) => timer.executionId),
      ]).size,
      leases: timers.size,
      pendingMaterializations: [...pending.values()].reduce(
        (count, state) => count + state.count,
        0,
      ),
    }),
    async stop() {
      stopped = true;
      for (const timer of timers.values()) timer.cancel();
      timers.clear();
    },
  };
}
function repositoriesForAuthority(
  github: CompiledGitHubAuthority,
  triggerContext: unknown,
): readonly string[] {
  if (github.repositories !== undefined) return github.repositories;
  if (
    typeof triggerContext === "object" &&
    triggerContext !== null &&
    "provider" in triggerContext &&
    triggerContext.provider === "github" &&
    "target" in triggerContext &&
    typeof triggerContext.target === "object" &&
    triggerContext.target !== null &&
    "repository" in triggerContext.target &&
    typeof triggerContext.target.repository === "string"
  ) {
    return [triggerContext.target.repository];
  }
  throw authorityError(
    "github_authority_scope_invalid",
    "github.repositories is required for this trigger source; Hub cannot safely expand authority to all installation repositories",
  );
}

function githubEnvironment(
  botUserId: number,
  botLogin: string,
  token: string,
  renew: boolean,
): Record<string, string> {
  return {
    GH_TOKEN: token,
    GIT_CONFIG_COUNT: "5",
    GIT_CONFIG_KEY_0: "user.name",
    GIT_CONFIG_VALUE_0: botLogin,
    GIT_CONFIG_KEY_1: "user.email",
    GIT_CONFIG_VALUE_1: `${botUserId}+${botLogin}@users.noreply.github.com`,
    GIT_CONFIG_KEY_2: "url.https://github.com/.insteadOf",
    GIT_CONFIG_VALUE_2: "git@github.com:",
    GIT_CONFIG_KEY_3: "url.https://github.com/.insteadOf",
    GIT_CONFIG_VALUE_3: "ssh://git@github.com/",
    GIT_CONFIG_KEY_4: "credential.https://github.com.helper",
    GIT_CONFIG_VALUE_4: renew ? GITHUB_RENEWING_CREDENTIAL_HELPER : "!gh auth git-credential",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
}

function terminalExecutionError(executionId: string): Error {
  return authorityError(
    "execution_terminal",
    `cannot materialize terminal execution ${executionId}`,
  );
}

function authorityStoppedError(): Error {
  return authorityError("execution_authority_stopped", "execution authority is stopped");
}

function authorityError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}
