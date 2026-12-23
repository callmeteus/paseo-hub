import type { Logger } from "pino";
import type { ProviderEventAcceptance } from "../db/types.js";
import { logger } from "../logger.js";

type EventAuditLogger = Pick<Logger, "info">;

export function logProviderEventIntake(input: {
  provider: "github" | "slack" | "discord" | "linear" | "telegram";
  source: string;
  deliveryId: string;
  acceptance: ProviderEventAcceptance;
  repository?: string | undefined;
  resourceId?: string | undefined;
  log?: EventAuditLogger;
  debugHandlerCount?: number | undefined;
}): void {
  const acceptance = input.acceptance;
  (input.log ?? logger).info(
    {
      provider: input.provider,
      source: input.source,
      deliveryId: input.deliveryId,
      receiptId: acceptance.receiptId,
      outcome: acceptance.status,
      ...(acceptance.status === "accepted" ? { routeCount: acceptance.events.length } : {}),
      ...(acceptance.status === "dropped" ? { reason: acceptance.reason } : {}),
      ...(input.repository === undefined ? {} : { repository: input.repository }),
      ...(input.resourceId === undefined ? {} : { resourceId: input.resourceId }),
      ...(input.debugHandlerCount === undefined
        ? {}
        : { debugHandlerCount: input.debugHandlerCount }),
    },
    "provider event intake completed",
  );
}

export function logProviderEventRouting(input: {
  source: string;
  deliveryId: string;
  receiptId: string;
  projectId: string;
  triggerNames: readonly string[];
  acceptedCount: number;
  rejectedCount: number;
  suppressedTriggerNames?: readonly string[] | undefined;
  suppressedCount?: number | undefined;
  dropReason?: string | undefined;
  /** `provider:answer` for each provider that names the source, on a drop. */
  providerAnswers?: readonly string[];
  log?: EventAuditLogger;
}): void {
  (input.log ?? logger).info(
    {
      source: input.source,
      deliveryId: input.deliveryId,
      receiptId: input.receiptId,
      projectId: input.projectId,
      outcome: input.dropReason === undefined ? "matched" : "dropped",
      ...(input.dropReason === undefined
        ? {
            triggerNames: input.triggerNames,
            acceptedCount: input.acceptedCount,
            rejectedCount: input.rejectedCount,
          }
        : {
            reason: input.dropReason,
            ...(input.providerAnswers === undefined
              ? {}
              : { providerAnswers: input.providerAnswers }),
          }),
      ...(input.suppressedTriggerNames === undefined
        ? {}
        : { suppressedTriggerNames: input.suppressedTriggerNames }),
      ...(input.suppressedCount === undefined ? {} : { suppressedCount: input.suppressedCount }),
    },
    "provider event routing completed",
  );
}
