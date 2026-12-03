import { z } from "zod";

/**
 * A provider API call made while preparing a run failed.
 *
 * The dispatch layer only knows the failure reason string that is persisted on the run,
 * so the facts a person needs (which service, which operation, which status) travel
 * inside the reason, the same way the MCP preflight failure does. Nothing secret goes in:
 * no request headers, no token, no response body beyond GitHub's own short message.
 */
export interface IntegrationRequestFailureDetail {
  provider: "github";
  /** Stable identifier of the operation, never a localized sentence. */
  operation: IntegrationRequestOperation;
  status?: number;
  /** The provider's own short message, already stripped of anything token-shaped. */
  message?: string;
  /** Repositories the operation was scoped to, when it was scoped to any. */
  repositories?: readonly string[];
}

export type IntegrationRequestOperation =
  | "github.installation.read"
  | "github.installation_token.mint"
  | "github.app_bot_identity.read";

const OPERATIONS = [
  "github.installation.read",
  "github.installation_token.mint",
  "github.app_bot_identity.read",
] as const satisfies readonly IntegrationRequestOperation[];

const GITHUB_TOKEN_PATTERN = /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,})\b/gu;
const MAX_MESSAGE_LENGTH = 300;

export class IntegrationRequestFailure extends Error {
  readonly code = "integration_request_failed";

  constructor(
    readonly detail: IntegrationRequestFailureDetail,
    options?: { cause?: unknown },
  ) {
    super(
      `${detail.operation} failed${detail.status === undefined ? "" : ` with ${detail.status}`}`,
    );
    this.name = "IntegrationRequestFailure";
    this.cause = options?.cause;
  }
}

/** Facts a provider error exposes without trusting its text. */
export function integrationFailureDetail(
  provider: "github",
  operation: IntegrationRequestOperation,
  error: unknown,
  options: { repositories?: readonly string[] } = {},
): IntegrationRequestFailureDetail {
  const status = errorProperty(error, "status");
  const message = error instanceof Error ? error.message : undefined;
  return {
    provider,
    operation,
    ...(typeof status === "number" && Number.isInteger(status) ? { status } : {}),
    ...(message === undefined ? {} : { message: safeMessage(message) }),
    ...(options.repositories === undefined ? {} : { repositories: [...options.repositories] }),
  };
}

export function integrationRequestFailureReason(detail: IntegrationRequestFailureDetail): string {
  return JSON.stringify({ error: "integration_request", ...detail });
}

const ReasonSchema = z
  .object({
    error: z.literal("integration_request"),
    provider: z.literal("github"),
    operation: z.enum(OPERATIONS),
    status: z.number().int().optional(),
    message: z.string().optional(),
    repositories: z.array(z.string()).optional(),
  })
  .passthrough();

export function readIntegrationRequestFailureReason(
  reason: string,
): IntegrationRequestFailureDetail | undefined {
  if (!reason.startsWith("{")) return undefined;
  try {
    const parsed: unknown = JSON.parse(reason);
    const result = ReasonSchema.safeParse(parsed);
    if (!result.success) return undefined;
    const value = result.data;
    return {
      provider: value.provider,
      operation: value.operation,
      ...(value.status === undefined ? {} : { status: value.status }),
      ...(value.message === undefined ? {} : { message: value.message }),
      ...(value.repositories === undefined ? {} : { repositories: value.repositories }),
    };
  } catch {
    return undefined;
  }
}

/** Facts for the failure log: the operation name, the status and the provider's message. */
export function integrationRequestDiagnostic(
  detail: IntegrationRequestFailureDetail,
): Record<string, unknown> {
  return {
    provider: detail.provider,
    operation: detail.operation,
    ...(detail.status === undefined ? {} : { status: detail.status }),
    ...(detail.message === undefined ? {} : { message: detail.message }),
    ...(detail.repositories === undefined ? {} : { repositories: [...detail.repositories] }),
  };
}

function safeMessage(message: string): string {
  return message.replace(GITHUB_TOKEN_PATTERN, "[redacted]").slice(0, MAX_MESSAGE_LENGTH);
}

function errorProperty(error: unknown, key: string): unknown {
  if (typeof error !== "object" || error === null) return undefined;
  return Reflect.get(error, key);
}
