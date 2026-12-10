import { randomBytes } from "node:crypto";
import { validateHeaderName, type IncomingMessage } from "node:http";
import { fileURLToPath } from "node:url";
import type { Duplex } from "node:stream";
import type { Logger } from "pino";
import type { RuntimeConfig } from "./config/index.js";
import { createDatabase } from "./db/pg.js";
import { ReceiptRetention } from "./receipt-retention/index.js";
import type { Database } from "./db/types.js";
import {
  embeddedDatabaseRuntime,
  postgresDatabaseRuntime,
  type DatabaseRuntime,
  type DatabaseRuntimeBundle,
} from "./db/runtime/index.js";
import type { Locks } from "./db/runtime/locks/index.js";
import { logger } from "./logger.js";
import { retryTransientStartupFailures } from "./startup-retry.js";
import { reportFailure } from "./failures/index.js";
import { installProcessFailureHandlers } from "./failures/process.js";
import { createFetchServer } from "./http/node-server.js";
import { loadBuiltStartServer } from "./server/build.js";
import { createAuthServer } from "./auth/server.js";
import { startApplication, stopApplication, type ApplicationRuntime } from "./server/runtime.js";
import { createApplicationRuntime } from "./application-runtime.js";
import {
  composeBilling,
  createStripeBillingClient,
  createStripeCatalogSource,
  readBillingConfig,
  type BillingRuntime,
} from "./billing/index.js";
import { composeEntitlements, type ComposedEntitlements } from "./auth/entitlements.js";
import { readInstanceAuthPolicy } from "./auth/instance-policy.js";
import { createRuntimeConfiguration } from "./runtime-configuration/index.js";
import { CompositionResources } from "./composition-resources.js";
import {
  DynamicProviderRuntime,
  activateProviderApplicationsAtStartup,
  createProviderApplicationInventory,
  createProviderApplicationStore,
  createProviderApplications,
  createProviderApplicationVerifier,
  readProviderApplicationEnvironment,
  resolveCallbackOrigin,
} from "./provider-applications/index.js";
import { createSlackSocketInstallationVerifier } from "./providers/slack/installation.js";
import {
  activateProviderConnectionsAtStartup,
  readConfiguredConnections,
} from "./provider-connections/index.js";
import {
  activateAutomationGitSyncsAtStartup,
  readConfiguredAutomationGitSyncs,
} from "./automation-sync/index.js";
import { resolveHubDataDirectory } from "./data-directory.js";
import { createInvitationMailer } from "./invitations/index.js";
import { composeEmailDelivery } from "./email/index.js";
import { createAccountMailer } from "./auth/account-emails.js";
import { migrateLegacyProjectTriggers } from "./triggers/migration.js";
import { loadConfiguredApproverPlugins } from "./approvers/plugins.js";

export function startProductionRuntime(): Promise<ApplicationRuntime> {
  return startApplication(createProductionRuntime);
}

export async function stopProductionRuntime(): Promise<void> {
  await stopApplication();
}

export async function handleDaemonUpgrade(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): Promise<void> {
  const runtime = await startProductionRuntime();
  if (runtime.hub.handleUpgrade === null) {
    socket.destroy();
    return;
  }
  await runtime.hub.handleUpgrade(request, socket, head);
}

async function createProductionRuntime(): Promise<ApplicationRuntime> {
  const resources = new CompositionResources();
  try {
    const config = loadRuntimeConfig();
    const { database, runtime, locks } = await createDatabaseHandle();
    resources.own(() => database.close());
    const migration = await migrateLegacyProjectTriggers(database);
    if (migration.projects > 0) {
      logger.info(migration, "migrated project configurations to organization triggers");
    }
    const identity = await resolveHubIdentity(runtime, readPort());
    const entitlements = composeEntitlements(database, runtime);
    resources.own(() => entitlements.close());
    const billingConfig = readBillingConfig();
    const emailDelivery = composeEmailDelivery();
    const invitationMailer =
      emailDelivery === undefined ? undefined : createInvitationMailer(emailDelivery);
    const accountMailer =
      emailDelivery === undefined ? undefined : createAccountMailer(emailDelivery);
    const billing =
      billingConfig === undefined
        ? null
        : composeBilling({
            config: billingConfig,
            database,
            catalogSource: createStripeCatalogSource(billingConfig.stripeSecretKey),
            billingClient: createStripeBillingClient(billingConfig.stripeSecretKey),
            seatUsage: entitlements.seatUsage,
          });
    // Sync on boot, per the plan. A Stripe outage here must not block the whole instance from
    // starting — only the marketing catalog goes stale until the next webhook or restart.
    await billing?.syncCatalog().catch((error: unknown) => {
      reportFailure(error, {
        operation: "billing.catalog.sync.startup",
        component: "billing",
        provider: "stripe",
      });
    });
    const auth = createProductionAuthServer(
      entitlements,
      runtime,
      locks,
      config.authPolicy,
      identity,
      config.trustedClientIpHeader,
      billing,
      invitationMailer,
      accountMailer,
    );
    resources.own(() => auth.close());
    await auth.initialize?.();
    const providerEnvironment = await readProviderApplicationEnvironment(process.env);
    const providerStore = createProviderApplicationStore(runtime, locks, database);
    const providerVerifier = createProviderApplicationVerifier();
    const providerInventory = createProviderApplicationInventory(runtime);
    const providerRuntime = new DynamicProviderRuntime({
      database,
      auth,
      applicationBaseUrl: identity.appUrl,
    });
    const providerApplications = createProviderApplications({
      auth,
      store: providerStore,
      environment: providerEnvironment,
      runtime: providerRuntime,
      verifier: providerVerifier,
      slackSocketVerifier: createSlackSocketInstallationVerifier(),
      slackDelivery: {
        status: () => providerRuntime.slackDelivery()?.status() ?? { state: "stopped" },
        retry: () => providerRuntime.slackDelivery()?.retry() ?? Promise.resolve(),
      },
      inventory: providerInventory,
      callbackOrigin: (request) => resolveCallbackOrigin(request, identity.explicitAppUrl),
      beginCandidateConnection: async (request, organizationId, returnRoute, begin) => {
        const organizationSlug = await providerInventory.organizationSlug(organizationId);
        if (organizationSlug === undefined) throw new Error("organization unavailable");
        const url = new URL(request.url);
        url.searchParams.set("organizationSlug", organizationSlug);
        url.searchParams.set("returnRoute", returnRoute);
        return begin(new Request(url, { method: "POST", headers: request.headers }));
      },
    });
    const application = await createApplicationRuntime({
      database,
      auth,
      entitlements: entitlements.service,
      billing,
      registrations: providerRuntime.registrations(),
      providerApplications,
      publicBaseUrl: identity.appUrl,
      completionTokenSecret: identity.authSecret,
      close: () => resources.close(),
    });
    const activationFailures = await activateProviderApplicationsAtStartup({
      store: providerStore,
      environment: providerEnvironment,
      runtime: providerRuntime,
      verifier: providerVerifier,
      inventory: providerInventory,
      callbackOrigin: identity.appUrl,
    });
    for (const { provider, error } of activationFailures) {
      reportFailure(error, {
        operation: "provider_application.activate_at_startup",
        component: "provider_applications",
        provider,
      });
    }
    // A provider that timed out at boot (Telegram getMe ETIMEDOUT, a 5xx) is retried in the
    // background. A rejected credential is not: it was reported above and stays down.
    const applicationRetry = retryTransientStartupFailures({
      failures: activationFailures,
      key: ({ provider }) => provider,
      context: ({ provider }) => ({
        operation: "provider_application.activate_at_startup",
        component: "provider_applications",
        provider,
      }),
      retry: (failed) =>
        activateProviderApplicationsAtStartup({
          store: providerStore,
          environment: providerEnvironment,
          runtime: providerRuntime,
          verifier: providerVerifier,
          inventory: providerInventory,
          callbackOrigin: identity.appUrl,
          only: failed.map(({ provider }) => provider),
        }),
    });
    resources.own(() => Promise.resolve(applicationRetry.stop()));
    // Connections declared in the environment are re-applied on every boot. A malformed
    // declaration is reported and skipped: a config typo must not keep the instance down.
    const configuredConnections = await readConfiguredConnections(process.env).catch(
      (error: unknown) => {
        reportFailure(error, {
          operation: "provider_connection.read_environment",
          component: "provider_connections",
        });
        return [];
      },
    );
    const connectionFailures = await activateProviderConnectionsAtStartup({
      database: runtime,
      connections: configuredConnections,
      applications: providerEnvironment,
    });
    for (const { provider, error } of connectionFailures) {
      reportFailure(error, {
        operation: "provider_connection.activate_at_startup",
        component: "provider_connections",
        provider,
      });
    }
    const connectionRetry = retryTransientStartupFailures({
      failures: connectionFailures,
      key: ({ provider, organization, resource }) => `${provider}/${organization}/${resource}`,
      context: ({ provider, organization }) => ({
        operation: "provider_connection.activate_at_startup",
        component: "provider_connections",
        provider,
        organizationSlug: organization,
      }),
      // Activation is an idempotent upsert, so the declarations of the failed connections are
      // simply applied again; a chat that already succeeded is refreshed, not duplicated.
      retry: (failed) =>
        activateProviderConnectionsAtStartup({
          database: runtime,
          connections: configuredConnections.filter((connection) =>
            failed.some(
              (failure) =>
                failure.provider === connection.provider &&
                failure.organization === connection.organization,
            ),
          ),
          applications: providerEnvironment,
        }),
    });
    resources.own(() => Promise.resolve(connectionRetry.stop()));
    // The automation git sync declaration is applied after the connections, because it resolves
    // the GitHub connection by slug and a connection created earlier in this boot is the one it
    // must point at.
    const configuredSyncs = await readConfiguredAutomationGitSyncs(process.env).catch(
      (error: unknown) => {
        reportFailure(error, {
          operation: "automation_git_sync.read_environment",
          component: "automation_sync",
        });
        return [];
      },
    );
    const syncFailures = await activateAutomationGitSyncsAtStartup({
      database: runtime,
      syncs: configuredSyncs,
      applications: providerEnvironment,
    });
    for (const { organization, connection, error } of syncFailures) {
      reportFailure(error, {
        operation: "automation_git_sync.activate_at_startup",
        component: "automation_sync",
        organizationSlug: organization,
        connectionSlug: connection,
      });
    }
    // Plugin modules are operator code. A bad declaration is logged and left
    // unregistered, so a card that names it cannot accept a click by mistake.
    await loadConfiguredApproverPlugins(process.env).catch((error: unknown) => {
      reportFailure(error, {
        operation: "approver_plugin.read_environment",
        component: "approver_plugins",
      });
    });
    const receiptRetention = new ReceiptRetention(runtime);
    resources.own(() => receiptRetention.stop());
    receiptRetention.start();
    return application;
  } catch (error) {
    await resources.close();
    throw error;
  }
}

function createProductionAuthServer(
  entitlements: ComposedEntitlements,
  database: DatabaseRuntime,
  locks: Locks,
  authPolicy: RuntimeConfig["authPolicy"],
  identity: HubIdentity,
  trustedClientIpHeader: string | undefined,
  billing: BillingRuntime | null,
  invitationMailer: ReturnType<typeof createInvitationMailer> | undefined,
  accountMailer: ReturnType<typeof createAccountMailer> | undefined,
) {
  return createAuthServer({
    database,
    locks,
    entitlements: entitlements.service,
    secret: identity.authSecret,
    baseURL: identity.appUrl,
    policy: authPolicy,
    ...(trustedClientIpHeader === undefined ? {} : { trustedClientIpHeader }),
    ...(invitationMailer === undefined ? {} : { invitationMailer }),
    ...(accountMailer === undefined ? {} : { accountMailer }),
    // Hosted: new organizations are stamped with the Free plan and stay on it until someone buys
    // a plan. Self-hosted keeps the unlimited default and never touches Stripe.
    ...(billing === null
      ? {}
      : {
          provisioningEntitlements: () => billing.provisioningEntitlement(),
          onMembershipChanged: (organizationId: string) => billing.reportSeatUsage(organizationId),
        }),
  });
}

async function createDatabaseHandle(): Promise<DatabaseRuntimeBundle & { database: Database }> {
  const databaseUrl = process.env["DATABASE_URL"];
  if (databaseUrl !== undefined && databaseUrl.length > 0) {
    return initializeDatabaseRuntime(
      () => postgresDatabaseRuntime(databaseUrl),
      "database runtime ready: postgres",
    );
  }

  const dataDirectory = resolveHubDataDirectory();
  return initializeDatabaseRuntime(
    () => embeddedDatabaseRuntime(dataDirectory),
    `database runtime ready: embedded (${dataDirectory})`,
  );
}

async function initializeDatabaseRuntime(
  createRuntime: () => Promise<DatabaseRuntimeBundle>,
  readyMessage: string,
): Promise<DatabaseRuntimeBundle & { database: Database }> {
  let bundle: DatabaseRuntimeBundle | undefined;
  try {
    bundle = await createRuntime();
    await bundle.runtime.migrate();
    logger.info(readyMessage);
    return { ...bundle, database: createDatabase(bundle.runtime, bundle.locks) };
  } catch (error) {
    if (bundle !== undefined) {
      try {
        await bundle.runtime.close();
      } catch (closeError) {
        reportFailure(closeError, {
          operation: "database.startup.cleanup",
          component: "database",
        });
      }
    }
    reportFailure(error, { operation: "database.startup", component: "database" });
    throw error;
  }
}

function loadRuntimeConfig(): RuntimeConfig {
  const trustedClientIpHeader = process.env["PASEO_HUB_TRUSTED_CLIENT_IP_HEADER"];
  if (trustedClientIpHeader !== undefined) validateHeaderName(trustedClientIpHeader);
  return {
    bind: process.env["PASEO_HUB_BIND"] ?? "0.0.0.0",
    ...(trustedClientIpHeader === undefined ? {} : { trustedClientIpHeader }),
    authPolicy: readInstanceAuthPolicy(process.env),
  };
}

interface HubIdentity {
  appUrl: string;
  authSecret: string;
  explicitAppUrl?: string;
}

async function resolveHubIdentity(
  database: DatabaseRuntime,
  effectivePort: number,
): Promise<HubIdentity> {
  const configuredAppUrl = nonEmptyEnvironment(process.env["PASEO_HUB_APP_URL"]);
  const configuredAuthSecret = process.env["PASEO_HUB_AUTH_SECRET"];
  const configuration = createRuntimeConfiguration({
    database,
    environment: {
      ...(configuredAppUrl === undefined ? {} : { appUrl: configuredAppUrl }),
      ...(configuredAuthSecret === undefined ? {} : { authSecret: configuredAuthSecret }),
    },
    effectivePort,
    randomBytes,
  });
  return {
    appUrl: await configuration.publicUrl(),
    authSecret: await configuration.authSecret(),
    ...(configuredAppUrl === undefined ? {} : { explicitAppUrl: configuredAppUrl }),
  };
}

function nonEmptyEnvironment(value: string | undefined): string | undefined {
  return value === undefined || value.trim().length === 0 ? undefined : value;
}

async function main(): Promise<void> {
  const removeProcessFailureHandlers = installProcessFailureHandlers();
  const build = await loadBuiltStartServer();
  await build.startProductionRuntime();
  const config = loadRuntimeConfig();
  const port = readPort();
  const canonicalRequestOrigin = nonEmptyEnvironment(process.env["PASEO_HUB_APP_URL"]);
  const server = createFetchServer((request) => build.default.fetch(request), {
    ...(config.trustedClientIpHeader === undefined
      ? {}
      : { trustedClientIpHeader: config.trustedClientIpHeader }),
    ...(canonicalRequestOrigin === undefined ? {} : { canonicalRequestOrigin }),
  });
  server.on("upgrade", (request, socket, head) => {
    void handleDaemonUpgradeRequest({
      request,
      socket,
      handle: () => build.handleDaemonUpgrade(request, socket, head),
    });
  });
  const appUrl =
    nonEmptyEnvironment(process.env["PASEO_HUB_APP_URL"]) ?? `http://localhost:${port}`;
  server.listen(port, config.bind, () => {
    logger.info(`server started, available at: ${appUrl}`);
  });

  const stop = async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error !== undefined) {
          reject(error);
          return;
        }
        resolve();
      });
    });
    await build.stopProductionRuntime();
  };
  const stopAfterSignal = () => {
    void finalizeSignalShutdown(shutdownProductionServer(stop), {
      exit: (code) => process.exit(code),
      after: (ms, fn) => {
        const timer = setTimeout(fn, ms);
        return () => clearTimeout(timer);
      },
    }).finally(removeProcessFailureHandlers);
  };
  process.once("SIGTERM", stopAfterSignal);
  process.once("SIGINT", stopAfterSignal);
}

/**
 * Guarantee that a signal-triggered shutdown actually ends the process.
 *
 * `server.close()` only stops the HTTP listener; it does not tear down the
 * Slack Socket Mode / Telegram connections. A process that has lost its HTTP
 * port but still holds those sockets is a zombie: it answers no RPC and no
 * health check while `pgrep` still reports it alive, so a process-based
 * supervisor never restarts it. Always exit explicitly once graceful
 * shutdown settles, and force an exit if graceful shutdown hangs.
 */
export function finalizeSignalShutdown(
  result: Promise<boolean>,
  actions: {
    exit(code: number): void;
    after(ms: number, fn: () => void): () => void;
  },
): Promise<void> {
  const cancelWatchdog = actions.after(FORCED_EXIT_MS, () => actions.exit(1));
  return result.then(
    (clean) => {
      cancelWatchdog();
      actions.exit(clean ? 0 : 1);
      return undefined;
    },
    () => {
      cancelWatchdog();
      actions.exit(1);
      return undefined;
    },
  );
}

const FORCED_EXIT_MS = 10_000;

export async function shutdownProductionServer(
  stop: () => Promise<void>,
  failureLogger?: Pick<Logger, "warn" | "error">,
): Promise<boolean> {
  try {
    await stop();
    return true;
  } catch (error) {
    reportFailure(
      error,
      { operation: "server.shutdown", component: "server" },
      failureLogger === undefined ? {} : { logger: failureLogger },
    );
    return false;
  }
}

export async function handleDaemonUpgradeRequest(options: {
  request: Pick<IncomingMessage, "method" | "url">;
  socket: Pick<Duplex, "destroy">;
  handle(): Promise<void>;
  logger?: Pick<Logger, "warn" | "error">;
}): Promise<void> {
  try {
    await options.handle();
  } catch (error) {
    reportFailure(
      error,
      {
        operation: "daemon.upgrade",
        component: "daemons",
        ...(options.request.method === undefined ? {} : { method: options.request.method }),
        path: requestPath(options.request.url),
      },
      options.logger === undefined ? {} : { logger: options.logger },
    );
    options.socket.destroy();
  }
}

function requestPath(value: string | undefined): string {
  if (value === undefined) return "/";
  try {
    return new URL(value, "http://hub.invalid").pathname;
  } catch {
    return "/";
  }
}

function readPort(): number {
  const value = process.env["PORT"] ?? "3000";
  const port = Number(value);
  if (!Number.isInteger(port) || port <= 0) throw new Error(`invalid PORT value: ${value}`);
  return port;
}

export function runHubCommandLine(): void {
  main().catch((error: unknown) => {
    reportFailure(error, { operation: "server.startup.fatal", component: "server" });
    process.exit(1);
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) runHubCommandLine();
