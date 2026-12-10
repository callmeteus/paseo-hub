import { decodeEntitlementDenialFailureReason } from "../entitlements/denial.js";
import type { Database } from "../db/types.js";
import {
  readIntegrationRequestFailureReason,
  type IntegrationRequestFailureDetail,
} from "../failures/integration-request.js";
import { message, type MessageKey } from "../i18n/messages.js";
import { readMcpPreflightReason, type McpPreflightFailure } from "../mcp/schema.js";

export function isExecutionLimitDenial(reason: string): boolean {
  const denial = decodeEntitlementDenialFailureReason(reason);
  return (
    denial?.entitlement === "executions.monthly" && denial.kind === "meter" && denial.limit !== null
  );
}

export function missingBillingUrl(): Promise<string> {
  throw new Error("billing URL unavailable");
}

const TIMEOUT_FAILURE_REASONS = new Set(["whole_run_timeout", "step_hard_timeout", "timeout"]);
const IDLE_FAILURE_REASONS = new Set(["idle_timeout", "step_idle_timeout"]);
const MACHINE_FAILURE_REASONS = new Set(["launch_failed", "daemon_disconnected"]);
const INTERRUPTED_FAILURE_REASONS = new Set(["agent_interrupted"]);

const TIMEOUT_NOTICE: MessageKey = "failure.timeout";
const IDLE_NOTICE: MessageKey = "failure.idle";
const MACHINE_NOTICE: MessageKey = "failure.machine";
const INTERRUPTED_NOTICE: MessageKey = "failure.interrupted";
const UNKNOWN_NOTICE: MessageKey = "failure.unknown";
const DENIED_TOOLS_PROVIDER_REASON = /^Provider '([^']+)' cannot deny tools$/u;

/**
 * The key of the sentence a person reads when an agent run did not finish.
 *
 * The raw reason is an internal deadline or lifecycle name. It never reaches the
 * conversation, so an unrecognized reason falls back to the generic sentence.
 *
 * @param reason - Failure reason recorded on the run
 * @returns The catalog key of the notice to post
 */
function mcpPreflightNotice(failure: McpPreflightFailure, locale: string | undefined): string {
  if (failure.kind === "missing_tools") {
    const tools = (failure.missingTools ?? [])
      .map((tool) => `\`${tool.replaceAll("`", "'")}\``)
      .join(", ");
    return message(locale, "failure.mcpMissingTools", { server: failure.server, tools });
  }
  if (failure.kind === "unset_env") {
    return message(locale, "failure.mcpUnsetEnv", {
      server: failure.server,
      name: failure.name ?? "",
    });
  }
  if (failure.kind === "header") {
    return message(locale, "failure.mcpHeader", { server: failure.server });
  }
  if (failure.kind === "unsupported") {
    return message(locale, "failure.mcpUnsupported", { server: failure.server });
  }
  return message(locale, "failure.mcpUnreachable", { server: failure.server });
}

/**
 * The sentence a person reads when a provider call failed while the run was being prepared.
 *
 * The reason string already carries the provider, the operation and the status, so the
 * notice can say what was inaccessible instead of "a problem".
 */
function integrationRequestNotice(
  failure: IntegrationRequestFailureDetail,
  locale: string | undefined,
): string {
  const status = failure.status === undefined ? "" : ` (HTTP ${String(failure.status)})`;
  const repository =
    failure.repositories !== undefined && failure.repositories.length === 1
      ? failure.repositories[0]
      : undefined;
  return repository === undefined
    ? message(locale, "failure.githubAccess", { status })
    : message(locale, "failure.githubRepositoryAccess", { repository, status });
}

function agentFailureMessageKey(reason: string): MessageKey {
  if (TIMEOUT_FAILURE_REASONS.has(reason)) return TIMEOUT_NOTICE;
  if (IDLE_FAILURE_REASONS.has(reason)) return IDLE_NOTICE;
  if (MACHINE_FAILURE_REASONS.has(reason)) return MACHINE_NOTICE;
  if (INTERRUPTED_FAILURE_REASONS.has(reason)) return INTERRUPTED_NOTICE;
  return UNKNOWN_NOTICE;
}

/**
 * The notice a person reads when an agent run did not finish.
 *
 * @param reason - Failure reason recorded on the run
 * @param organizationId - Organization that owns the run
 * @param billingUrlForOrganization - Resolves the billing page for the denial notice
 * @param options - Clock for the month and reset day, and the trigger locale
 * @returns The notice to post
 */
export async function agentFailureNotice(
  reason: string,
  organizationId: string,
  billingUrlForOrganization: (organizationId: string) => Promise<string>,
  options: { now?: Date; locale?: string | undefined } = {},
): Promise<string> {
  const integration = readIntegrationRequestFailureReason(reason);
  if (integration !== undefined) return integrationRequestNotice(integration, options.locale);
  const preflight = readMcpPreflightReason(reason);
  if (preflight !== undefined) return mcpPreflightNotice(preflight, options.locale);
  if (reason === "denied_tools_unsupported") {
    return message(options.locale, "failure.deniedToolsUnsupported");
  }
  const deniedToolsProvider = DENIED_TOOLS_PROVIDER_REASON.exec(reason)?.[1];
  if (deniedToolsProvider !== undefined) {
    return message(options.locale, "failure.deniedToolsProvider", {
      provider: deniedToolsProvider,
    });
  }
  if (!isExecutionLimitDenial(reason))
    return message(options.locale, agentFailureMessageKey(reason));
  const denial = decodeEntitlementDenialFailureReason(reason)!;
  const now = options.now ?? new Date();
  const month = new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" }).format(now);
  const reset = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const resetDay = new Intl.DateTimeFormat("en-US", {
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  }).format(reset);
  const billingUrl = await billingUrlForOrganization(organizationId);
  return `This org has used its ${denial.limit} free runs for ${month}. Runs reset on ${resetDay}, or upgrade to Pro under Billing: ${billingUrl}`;
}

const MAX_FAILURE_DETAILS = 1500;

/**
 * The sentence a person reads, plus the daemon text when the reason is not a catalogued code.
 *
 * Catalogued reasons already say what happened. An unrecognized reason, including a
 * provider sentence, stays out of the sentence and is collapsed by the provider. When the
 * daemon reported its own cause (`options.detail`), a catalogued sentence keeps that cause
 * collapsed under it, so the person reads the plain sentence and an engineer finds the error.
 */
export async function agentFailureCard(
  reason: string,
  organizationId: string,
  billingUrlForOrganization: (organizationId: string) => Promise<string>,
  options: { now?: Date; locale?: string | undefined; detail?: string | undefined } = {},
): Promise<{ summary: string; details: string }> {
  return {
    summary: await agentFailureNotice(reason, organizationId, billingUrlForOrganization, options),
    details: isCataloguedFailure(reason)
      ? truncateDetails(options.detail ?? "")
      : failureDetails(reason),
  };
}

function failureDetails(reason: string): string {
  if (isCataloguedFailure(reason)) return "";
  return truncateDetails(reason);
}

function truncateDetails(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_FAILURE_DETAILS) return trimmed;
  return `${trimmed.slice(0, MAX_FAILURE_DETAILS - 3)}...`;
}

function isCataloguedFailure(reason: string): boolean {
  if (readIntegrationRequestFailureReason(reason) !== undefined) return true;
  if (readMcpPreflightReason(reason) !== undefined) return true;
  if (reason === "denied_tools_unsupported") return true;
  if (DENIED_TOOLS_PROVIDER_REASON.test(reason)) return true;
  if (isExecutionLimitDenial(reason)) return true;
  return agentFailureMessageKey(reason) !== UNKNOWN_NOTICE;
}

export async function organizationBillingUrl(
  database: Database,
  publicBaseUrl: string,
  organizationId: string,
): Promise<string> {
  const slug = await database.findOrganizationSlugById(organizationId);
  if (slug === undefined) throw new Error(`organization not found: ${organizationId}`);
  return new URL(`/o/${encodeURIComponent(slug)}/settings/billing`, publicBaseUrl).toString();
}
