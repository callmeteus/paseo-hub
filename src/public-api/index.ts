import { randomUUID } from "node:crypto";
import type { OperationAuthenticator } from "../auth/operation-auth.js";
import { isDatabaseUnavailableError } from "../db/errors.js";
import { reportFailure } from "../failures/index.js";
import type {
  DeleteTriggerResult,
  DispatchManualRunResult,
  InstallConfigurationResult,
  InstallTriggerResult,
  IssueEnrollmentTokenResult,
  ListProjectsResult,
  ListSlackChannelsResult,
  ListTriggersResult,
  ListConfigurationResourcesResult,
  ListSetupResourcesResult,
  PublicAuthorization,
  PublicOperations,
  ReadSlackMessagesResult,
  RetryRunResult,
  RevokeDaemonResult,
  ValidateConfigurationResult,
  ValidateTriggerResult,
} from "../public-operations/index.js";
import {
  DeletedTriggerSchema,
  DispatchedManualRunSchema,
  EnrollmentTokenSchema,
  RetriedRunSchema,
  RevokedDaemonSchema,
  InstalledConfigurationSchema,
  InstalledTriggerSchema,
  ProjectListSchema,
  TriggerListSchema,
  ConfigurationResourcesSchema,
  SetupResourcesSchema,
  ValidatedConfigurationSchema,
  ValidatedTriggerSchema,
} from "./contracts.js";
import { publicOpenApiDocument } from "./openapi.js";
import {
  publicOperation,
  publicOperationManifest,
  type PublicOperationId,
  type PublicOperationDefinition,
} from "./operation-manifest.js";
import {
  assertNever,
  infrastructureProblem,
  problem,
  success,
  validationProblem,
} from "./problem-response.js";
import {
  isSlackChannelsResult,
  isSlackMessagesResult,
  slackChannelsResponse,
  slackMessagesResponse,
} from "./slack-response.js";

export type { PublicOperationId } from "./operation-manifest.js";

type PublicOperationResult =
  | ValidateTriggerResult
  | InstallTriggerResult
  | DeleteTriggerResult
  | ListTriggersResult
  | ListSlackChannelsResult
  | ReadSlackMessagesResult
  | ListProjectsResult
  | ListConfigurationResourcesResult
  | ListSetupResourcesResult
  | ValidateConfigurationResult
  | InstallConfigurationResult
  | DispatchManualRunResult
  | RetryRunResult
  | IssueEnrollmentTokenResult
  | RevokeDaemonResult;

export interface PublicApi {
  handle(request: Request): Promise<Response>;
  handleOperation(id: PublicOperationId, request: Request): Promise<Response>;
  openapi(): Response;
}

export type PublicApiComposition =
  | { status: "enabled"; authenticator: OperationAuthenticator }
  | { status: "unavailable" };

export function createPublicApi(
  composition: PublicApiComposition,
  operations: PublicOperations | null,
): PublicApi {
  if (composition.status === "enabled" && operations === null) {
    throw new Error("enabled public API requires application operations");
  }
  return {
    handle(request) {
      const url = new URL(request.url);
      const requestId = request.headers.get("x-request-id")?.trim() || randomUUID();
      const pathMatches = publicOperationManifest.flatMap((route) => {
        const pathParameters = matchPublicPath(route.path, url.pathname);
        return pathParameters === undefined ? [] : [{ route, pathParameters }];
      });
      if (pathMatches.length === 0) return Promise.resolve(notFoundProblem(requestId));
      const match = pathMatches.find(
        ({ route }) => route.method.toUpperCase() === request.method.toUpperCase(),
      );
      if (match === undefined) {
        return Promise.resolve(methodNotAllowedProblem(requestId, pathMatches));
      }
      return executeSafely(
        match.route.id,
        request,
        requestId,
        composition,
        operations,
        match.pathParameters,
      );
    },
    handleOperation(id, request) {
      const requestId = request.headers.get("x-request-id")?.trim() || randomUUID();
      const pathParameters =
        matchPublicPath(publicOperation(id).path, new URL(request.url).pathname) ?? {};
      return executeSafely(id, request, requestId, composition, operations, pathParameters);
    },
    openapi() {
      return Response.json(publicOpenApiDocument, {
        headers: { "cache-control": "public, max-age=300" },
      });
    },
  };
}

/**
 * Matches a manifest path against a request pathname.
 *
 * A `{name}` segment captures exactly one non-empty segment; every other segment must be equal.
 *
 * @param pattern - Manifest path, such as `/api/v1/triggers/{name}`
 * @param pathname - Request pathname
 * @returns Captured segments, or undefined when the path does not match
 */
function matchPublicPath(
  pattern: string,
  pathname: string,
): Readonly<Record<string, string>> | undefined {
  const patternSegments = pattern.split("/");
  const pathSegments = pathname.split("/");
  if (patternSegments.length !== pathSegments.length) return undefined;
  const parameters: Record<string, string> = {};
  for (const [index, patternSegment] of patternSegments.entries()) {
    const pathSegment = pathSegments[index] ?? "";
    if (patternSegment.startsWith("{") && patternSegment.endsWith("}")) {
      if (pathSegment.length === 0) return undefined;
      let decoded: string;
      try {
        decoded = decodeURIComponent(pathSegment);
      } catch {
        return undefined;
      }
      parameters[patternSegment.slice(1, -1)] = decoded;
      continue;
    }
    if (patternSegment !== pathSegment) return undefined;
  }
  return parameters;
}

async function executeSafely(
  id: PublicOperationId,
  request: Request,
  requestId: string,
  composition: PublicApiComposition,
  operations: PublicOperations | null,
  pathParameters: Readonly<Record<string, string>> = {},
): Promise<Response> {
  try {
    if (composition.status === "unavailable" || operations === null) {
      return problem(
        requestId,
        503,
        "infrastructure_unavailable",
        "Service unavailable",
        "Public API authentication or storage is currently unavailable.",
      );
    }
    return await execute(
      id,
      request,
      requestId,
      composition.authenticator,
      operations,
      pathParameters,
    );
  } catch (error) {
    reportFailure(
      error,
      {
        operation: `public-api.${id}`,
        component: "public-api",
        requestId,
        status: isDatabaseUnavailableError(error) ? 503 : 500,
      },
      { status: isDatabaseUnavailableError(error) ? 503 : 500 },
    );
    if (isDatabaseUnavailableError(error)) return infrastructureProblem(requestId);
    return problem(
      requestId,
      500,
      "internal_error",
      "Internal server error",
      "The operation failed unexpectedly. Contact the Hub operator with the request ID.",
    );
  }
}

async function execute(
  id: PublicOperationId,
  request: Request,
  requestId: string,
  authenticator: OperationAuthenticator,
  operations: PublicOperations,
  pathParameters: Readonly<Record<string, string>>,
): Promise<Response> {
  const definition = publicOperation(id);
  const scope = definition.scope;
  let authorization;
  try {
    authorization = await authenticator.authorize(request, scope);
  } catch (error) {
    if (!isDatabaseUnavailableError(error)) throw error;
    return problem(
      requestId,
      503,
      "authentication_unavailable",
      "Authentication unavailable",
      "Bearer-credential authentication is currently unavailable. Retry the request later.",
    );
  }
  if (authorization.status === "unauthorized") {
    return problem(
      requestId,
      401,
      "unauthorized",
      "Authentication required",
      "Provide an active Paseo organization credential in the Authorization: Bearer header.",
    );
  }
  if (authorization.status === "forbidden") {
    return problem(
      requestId,
      403,
      "insufficient_scope",
      "Insufficient scope",
      `This operation requires the ${scope} scope.`,
    );
  }
  const access: PublicAuthorization = authorization.access;
  const parsedInput = await parseOperationInput(definition, request, requestId, pathParameters);
  if (!parsedInput.success) return parsedInput.response;
  const result = await definition.invoke(operations, access, parsedInput.input);
  return publicResultResponse(definition, requestId, result);
}

function notFoundProblem(requestId: string): Response {
  return problem(
    requestId,
    404,
    "not_found",
    "Not found",
    "No canonical API route matches this path.",
  );
}

function methodNotAllowedProblem(
  requestId: string,
  pathMatches: readonly { route: PublicOperationDefinition }[],
): Response {
  const response = problem(
    requestId,
    405,
    "method_not_allowed",
    "Method not allowed",
    "Use one of the methods listed in the Allow response header.",
  );
  response.headers.set(
    "allow",
    pathMatches.map(({ route }) => route.method.toUpperCase()).join(", "),
  );
  return response;
}

async function parseOperationInput(
  definition: PublicOperationDefinition,
  request: Request,
  requestId: string,
  pathParameters: Readonly<Record<string, string>>,
): Promise<{ success: true; input: unknown } | { success: false; response: Response }> {
  if (definition.pathSchema !== undefined) {
    const parsed = definition.pathSchema.safeParse(pathParameters);
    return parsed.success
      ? { success: true, input: parsed.data }
      : {
          success: false,
          response: validationProblem(
            requestId,
            parsed.error.issues,
            "The path contains invalid fields.",
          ),
        };
  }
  if (definition.requestSchema !== undefined) {
    const parsedBody = await readJson(request);
    if (!parsedBody.success) {
      return {
        success: false,
        response: problem(
          requestId,
          400,
          "invalid_json",
          "Invalid JSON",
          "Send a JSON request body using Content-Type: application/json.",
        ),
      };
    }
    const parsed = definition.requestSchema.safeParse(parsedBody.value);
    return parsed.success
      ? { success: true, input: parsed.data }
      : { success: false, response: validationProblem(requestId, parsed.error.issues) };
  }
  if (definition.querySchema !== undefined) {
    const parsed = definition.querySchema.safeParse(readQuery(request));
    return parsed.success
      ? { success: true, input: parsed.data }
      : {
          success: false,
          response: validationProblem(
            requestId,
            parsed.error.issues,
            "The query string contains invalid fields.",
          ),
        };
  }
  return { success: true, input: undefined };
}

function publicResultResponse(
  definition: PublicOperationDefinition,
  requestId: string,
  result: PublicOperationResult,
): Response {
  if (definition.resultMapping === "triggers") {
    if (!isTriggersResult(result)) throw new Error("invalid triggers operation result");
    return triggersResponse(requestId, result);
  }
  if (definition.resultMapping === "slack-channels") {
    if (!isSlackChannelsResult(result)) throw new Error("invalid slack channels result");
    return slackChannelsResponse(requestId, result);
  }
  if (definition.resultMapping === "slack-messages") {
    if (!isSlackMessagesResult(result)) throw new Error("invalid slack messages result");
    return slackMessagesResponse(requestId, result);
  }
  if (definition.resultMapping === "run-retry") {
    if (!isRetryRunResult(result)) throw new Error("invalid run retry operation result");
    return retryRunResponse(requestId, result);
  }
  if (definition.resultMapping === "daemon-revocation") {
    if (!isRevokeDaemonResult(result)) throw new Error("invalid daemon revocation result");
    return daemonRevocationResponse(requestId, result);
  }
  if (definition.resultMapping === "trigger-deletion") {
    if (!isTriggerDeletionResult(result)) throw new Error("invalid trigger deletion result");
    return triggerDeletionResponse(requestId, result);
  }
  return operationResponse(definition.resultMapping, requestId, result);
}

/**
 * Reads a query string and drops blank values.
 *
 * @param request - Incoming public API request
 * @returns Named query fields
 */
function readQuery(request: Request): Record<string, string> {
  const query: Record<string, string> = {};
  const url = new URL(request.url);

  for (const [key, value] of url.searchParams) {
    const trimmed = value.trim();

    if (trimmed.length === 0) {
      continue;
    }

    query[key] = trimmed;
  }

  return query;
}

function operationResponse(
  mapping: Exclude<
    PublicOperationDefinition["resultMapping"],
    | "triggers"
    | "slack-channels"
    | "slack-messages"
    | "daemon-revocation"
    | "trigger-deletion"
    | "run-retry"
  >,
  requestId: string,
  result: PublicOperationResult,
): Response {
  switch (mapping) {
    case "trigger-validation":
      if (!isTriggerValidationResult(result)) throw new Error("invalid trigger validation result");
      return triggerValidationResponse(requestId, result);
    case "trigger-installation":
      if (!isTriggerInstallationResult(result)) {
        throw new Error("invalid trigger installation result");
      }
      return triggerInstallationResponse(requestId, result);
    case "projects":
      if (!isProjectsResult(result)) throw new Error("invalid projects operation result");
      return projectsResponse(requestId, result);
    case "configuration-resources":
      if (!isConfigurationResourcesResult(result))
        throw new Error("invalid configuration resources operation result");
      return configurationResourcesResponse(requestId, result);
    case "setup-resources":
      if (!isSetupResourcesResult(result))
        throw new Error("invalid setup resources operation result");
      return setupResourcesResponse(requestId, result);
    case "validation":
      if (!isValidationResult(result)) throw new Error("invalid validation operation result");
      return validationResponse(requestId, result);
    case "configuration":
      if (!isInstallationResult(result)) throw new Error("invalid configuration operation result");
      return installationResponse(requestId, result);
    case "manual-run":
      if (!isManualRunResult(result)) throw new Error("invalid manual-run operation result");
      return manualRunResponse(requestId, result);
    case "enrollment-token":
      if (!isEnrollmentResult(result)) throw new Error("invalid enrollment operation result");
      return enrollmentResponse(requestId, result);
  }
  return assertNever(mapping);
}

function triggersResponse(requestId: string, result: ListTriggersResult): Response {
  return result.status === "listed"
    ? success(requestId, 200, TriggerListSchema, { triggers: result.triggers })
    : infrastructureProblem(requestId);
}

function triggerValidationResponse(requestId: string, result: ValidateTriggerResult): Response {
  switch (result.status) {
    case "valid":
      return success(requestId, 200, ValidatedTriggerSchema, { name: result.name, valid: true });
    case "invalid_trigger":
      return problem(
        requestId,
        422,
        "invalid_trigger",
        "Invalid trigger",
        "Correct the self-contained trigger YAML.",
        result.issues,
      );
    case "infrastructure_unavailable":
      return infrastructureProblem(requestId);
  }
  return assertNever(result);
}

function triggerInstallationResponse(requestId: string, result: InstallTriggerResult): Response {
  switch (result.status) {
    case "installed":
      return success(requestId, 201, InstalledTriggerSchema, {
        triggerId: result.triggerId,
        name: result.name,
        revisionId: result.revisionId,
        version: result.version,
        active: true,
      });
    case "invalid_trigger":
      return problem(
        requestId,
        422,
        "invalid_trigger",
        "Invalid trigger",
        "Correct the self-contained trigger YAML and submit it again.",
        result.issues,
      );
    case "infrastructure_unavailable":
      return infrastructureProblem(requestId);
  }
  return assertNever(result);
}

function projectsResponse(requestId: string, result: ListProjectsResult): Response {
  return result.status === "listed"
    ? success(requestId, 200, ProjectListSchema, { projects: result.projects })
    : infrastructureProblem(requestId);
}

function configurationResourcesResponse(
  requestId: string,
  result: ListConfigurationResourcesResult,
): Response {
  return result.status === "listed"
    ? success(requestId, 200, ConfigurationResourcesSchema, {
        daemons: result.daemons,
        github: result.github,
        discord: result.discord,
        slack: result.slack,
        telegram: result.telegram,
        linear: result.linear,
      })
    : infrastructureProblem(requestId);
}

function setupResourcesResponse(requestId: string, result: ListSetupResourcesResult): Response {
  return result.status === "listed"
    ? success(requestId, 200, SetupResourcesSchema, {
        github: result.github,
        discord: result.discord,
        slack: result.slack,
      })
    : infrastructureProblem(requestId);
}

function validationResponse(requestId: string, result: ValidateConfigurationResult): Response {
  switch (result.status) {
    case "valid":
      return success(requestId, 200, ValidatedConfigurationSchema, {
        projectSlug: result.projectSlug,
        valid: true,
        ...(result.wouldCreateProject === true ? { wouldCreateProject: true } : {}),
      });
    case "project_not_found":
      return problem(
        requestId,
        404,
        "project_not_found",
        "Project not found",
        "No active project with that slug exists in the credential's organization.",
      );
    case "invalid_bundle":
      return problem(
        requestId,
        422,
        "invalid_configuration_bundle",
        "Invalid configuration bundle",
        "Correct the canonical Hub bundle files.",
        result.issues,
      );
    case "invalid_configuration":
      return problem(
        requestId,
        422,
        "invalid_configuration",
        "Invalid configuration",
        "See issues for configuration errors.",
        result.issues,
      );
    case "infrastructure_unavailable":
      return infrastructureProblem(requestId);
  }
  return assertNever(result);
}

async function readJson(
  request: Request,
): Promise<{ success: true; value: unknown } | { success: false }> {
  if (!request.headers.get("content-type")?.toLowerCase().includes("application/json")) {
    return { success: false };
  }
  try {
    return { success: true, value: await request.json() };
  } catch {
    return { success: false };
  }
}

function installationResponse(requestId: string, result: InstallConfigurationResult): Response {
  switch (result.status) {
    case "installed":
      return success(requestId, 201, InstalledConfigurationSchema, {
        projectSlug: result.projectSlug,
        versionId: result.versionId,
        version: result.version,
        active: result.active,
      });
    case "project_not_found":
      return problem(
        requestId,
        404,
        "project_not_found",
        "Project not found",
        "No active project with that slug exists in the credential's organization.",
      );
    case "invalid_bundle":
      return problem(
        requestId,
        422,
        "invalid_configuration_bundle",
        "Invalid configuration bundle",
        "Correct the canonical Hub bundle files and submit them again.",
        result.issues,
      );
    case "invalid_configuration":
      return problem(
        requestId,
        422,
        "invalid_configuration",
        "Invalid configuration",
        `Configuration revision ${result.versionId} was recorded but not activated.`,
        result.issues,
      );
    case "infrastructure_unavailable":
      return infrastructureProblem(requestId);
  }
  return assertNever(result);
}

function manualRunResponse(requestId: string, result: DispatchManualRunResult): Response {
  switch (result.status) {
    case "dispatched":
      return success(requestId, 200, DispatchedManualRunSchema, {
        deliveryKey: result.deliveryKey,
        providerEventReceiptId: result.providerEventReceiptId,
        triggerRunId: result.triggerRunId,
        configuredTriggerName: result.configuredTriggerName,
        workflowStatus: result.workflowStatus,
      });
    case "project_not_found":
      return problem(
        requestId,
        404,
        "project_not_found",
        "Project not found",
        "No active project with that slug exists in the credential's organization.",
      );
    case "actor_forbidden":
      return problem(
        requestId,
        403,
        "actor_forbidden",
        "Actor forbidden",
        "The configured manual trigger does not allow this actor.",
      );
    case "configuration_not_found":
      return problem(
        requestId,
        404,
        "configuration_not_found",
        "Configuration not found",
        "The requested configuration revision is not available.",
      );
    case "trigger_not_found":
      return problem(
        requestId,
        404,
        "trigger_not_found",
        "Trigger not found",
        "The active configuration has no matching manual trigger.",
      );
    case "expected_configuration_not_current":
      return problem(
        requestId,
        409,
        "configuration_changed",
        "Configuration changed",
        "expectedVersionId is not the configuration version selected for this delivery.",
      );
    case "daemon_offline":
      return problem(
        requestId,
        409,
        "daemon_offline",
        "Daemon offline",
        "The selected daemon is not connected. Reconnect it before retrying.",
      );
    case "invalid_input":
      return problem(
        requestId,
        400,
        "invalid_input",
        "Invalid trigger input",
        `Run ${result.triggerRunId} rejected the submitted input.`,
        result.issues,
      );
    case "dispatch_conflict":
      return problem(
        requestId,
        409,
        "dispatch_conflict",
        "Run not dispatched",
        "The durable event exists but no matching run is available yet. Retry with the same deliveryKey.",
      );
    case "infrastructure_unavailable":
      return infrastructureProblem(requestId);
  }
  return assertNever(result);
}

function enrollmentResponse(requestId: string, result: IssueEnrollmentTokenResult): Response {
  switch (result.status) {
    case "issued":
      return success(requestId, 201, EnrollmentTokenSchema, {
        token: result.token,
        expiresAt: result.expiresAt.toISOString(),
      });
    case "credential_revoked":
      return problem(
        requestId,
        401,
        "unauthorized",
        "Authentication required",
        "The organization credential was revoked before the enrollment token could be issued.",
      );
    case "infrastructure_unavailable":
      return infrastructureProblem(requestId);
  }
  return assertNever(result);
}

function isInstallationResult(result: PublicOperationResult): result is InstallConfigurationResult {
  return [
    "installed",
    "project_not_found",
    "invalid_bundle",
    "invalid_configuration",
    "infrastructure_unavailable",
  ].includes(result.status);
}

function isTriggerValidationResult(result: PublicOperationResult): result is ValidateTriggerResult {
  return (
    result.status === "infrastructure_unavailable" ||
    result.status === "invalid_trigger" ||
    (result.status === "valid" && "name" in result)
  );
}

function isTriggerInstallationResult(
  result: PublicOperationResult,
): result is InstallTriggerResult {
  return (
    result.status === "infrastructure_unavailable" ||
    result.status === "invalid_trigger" ||
    (result.status === "installed" && "triggerId" in result)
  );
}

function isTriggerDeletionResult(result: PublicOperationResult): result is DeleteTriggerResult {
  return (
    result.status === "infrastructure_unavailable" ||
    result.status === "trigger_not_found" ||
    (result.status === "deleted" && "name" in result)
  );
}

function isProjectsResult(result: PublicOperationResult): result is ListProjectsResult {
  return ["listed", "infrastructure_unavailable"].includes(result.status);
}

function isTriggersResult(result: PublicOperationResult): result is ListTriggersResult {
  return (
    result.status === "infrastructure_unavailable" ||
    (result.status === "listed" && "triggers" in result)
  );
}

function isConfigurationResourcesResult(
  result: PublicOperationResult,
): result is ListConfigurationResourcesResult {
  return (
    result.status === "infrastructure_unavailable" ||
    (result.status === "listed" && "daemons" in result)
  );
}

function isSetupResourcesResult(result: PublicOperationResult): result is ListSetupResourcesResult {
  return (
    result.status === "infrastructure_unavailable" ||
    (result.status === "listed" && "github" in result)
  );
}

function isValidationResult(result: PublicOperationResult): result is ValidateConfigurationResult {
  return [
    "valid",
    "project_not_found",
    "invalid_bundle",
    "invalid_configuration",
    "infrastructure_unavailable",
  ].includes(result.status);
}

function isManualRunResult(result: PublicOperationResult): result is DispatchManualRunResult {
  return [
    "dispatched",
    "project_not_found",
    "actor_forbidden",
    "daemon_offline",
    "expected_configuration_not_current",
    "configuration_not_found",
    "trigger_not_found",
    "invalid_input",
    "dispatch_conflict",
    "infrastructure_unavailable",
  ].includes(result.status);
}

function isEnrollmentResult(result: PublicOperationResult): result is IssueEnrollmentTokenResult {
  return ["issued", "credential_revoked", "infrastructure_unavailable"].includes(result.status);
}

function isRetryRunResult(result: PublicOperationResult): result is RetryRunResult {
  return [
    "retried",
    "receipt_not_found",
    "unsupported_event",
    "run_in_progress",
    "already_succeeded",
    "retry_dropped",
    "infrastructure_unavailable",
  ].includes(result.status);
}

function retryRunResponse(requestId: string, result: RetryRunResult): Response {
  switch (result.status) {
    case "retried":
      return success(requestId, 200, RetriedRunSchema, {
        deliveryId: result.deliveryId,
        retryDeliveryId: result.retryDeliveryId,
        providerEventReceiptId: result.providerEventReceiptId,
        retried: true,
      });
    case "receipt_not_found":
      return problem(
        requestId,
        404,
        "receipt_not_found",
        "Event not found",
        "No stored event has that delivery id in the credential's organization.",
      );
    case "unsupported_event":
      return problem(
        requestId,
        422,
        "unsupported_event",
        "Event cannot be replayed",
        "Only a stored Slack message or mention can be retried.",
      );
    case "run_in_progress":
      return problem(
        requestId,
        409,
        "run_in_progress",
        "Run in progress",
        "A run for that event has not finished. Wait for it, or stop it first.",
      );
    case "already_succeeded":
      return problem(
        requestId,
        409,
        "already_succeeded",
        "Run already succeeded",
        "Send force: true to run it again anyway.",
      );
    case "retry_dropped":
      return problem(
        requestId,
        422,
        "retry_dropped",
        "Retry was dropped",
        `The triggers did not take the event again (${result.reason}).`,
      );
    case "infrastructure_unavailable":
      return infrastructureProblem(requestId);
  }
  return assertNever(result);
}

function isRevokeDaemonResult(result: PublicOperationResult): result is RevokeDaemonResult {
  return ["revoked", "not_found", "daemon_online", "infrastructure_unavailable"].includes(
    result.status,
  );
}

function triggerDeletionResponse(requestId: string, result: DeleteTriggerResult): Response {
  switch (result.status) {
    case "deleted":
      return success(requestId, 200, DeletedTriggerSchema, {
        name: result.name,
        deleted: true,
      });
    case "trigger_not_found":
      return problem(
        requestId,
        404,
        "trigger_not_found",
        "Trigger not found",
        "No active trigger with that name exists in the credential's organization.",
      );
    case "infrastructure_unavailable":
      return infrastructureProblem(requestId);
  }
  return assertNever(result);
}

function daemonRevocationResponse(requestId: string, result: RevokeDaemonResult): Response {
  switch (result.status) {
    case "revoked":
      return success(requestId, 200, RevokedDaemonSchema, {
        daemonId: result.daemonId,
        slug: result.slug,
        revoked: true,
      });
    case "not_found":
      return problem(
        requestId,
        404,
        "daemon_not_found",
        "Daemon not found",
        "Check the daemon id against the daemons of this organization.",
      );
    case "daemon_online":
      return problem(
        requestId,
        409,
        "daemon_online",
        "Daemon is connected",
        "A connected daemon revokes itself with its own credential.",
      );
    case "infrastructure_unavailable":
      return infrastructureProblem(requestId);
  }
  return assertNever(result);
}

export { publicOpenApiDocument } from "./openapi.js";
export { publicOperationManifest } from "./operation-manifest.js";
export * from "./contracts.js";
