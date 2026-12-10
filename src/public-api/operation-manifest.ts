import type { ApiKeyScope } from "../auth/api-key-contract.js";
import type {
  DeleteTriggerResult,
  DispatchManualRunResult,
  InstallConfigurationResult,
  RetryRunResult,
  RevokeDaemonResult,
  InstallTriggerResult,
  IssueEnrollmentTokenResult,
  ListConfigurationResourcesResult,
  ListSetupResourcesResult,
  ListProjectsResult,
  ListSlackChannelsResult,
  ListTriggersResult,
  PublicOperations,
  ReadSlackMessagesResult,
  ValidateConfigurationResult,
  ValidateTriggerResult,
} from "../public-operations/index.js";
import {
  DeleteTriggerPathSchema,
  DispatchManualRunRequestSchema,
  DispatchedManualRunSchema,
  DeletedTriggerSchema,
  EnrollmentTokenSchema,
  InstallConfigurationRequestSchema,
  InstalledConfigurationSchema,
  InstalledTriggerSchema,
  ProjectListSchema,
  RetriedRunSchema,
  RetryRunRequestSchema,
  RevokeDaemonRequestSchema,
  RevokedDaemonSchema,
  TriggerListSchema,
  ConfigurationResourcesSchema,
  SetupResourcesSchema,
  SlackChannelListSchema,
  SlackChannelsQuerySchema,
  SlackMessageListSchema,
  SlackMessagesQuerySchema,
  ValidatedConfigurationSchema,
  TriggerYamlRequestSchema,
  ValidatedTriggerSchema,
} from "./contracts.js";

export type PublicOperationId =
  | "revokeDaemon"
  | "listTriggers"
  | "listSlackChannels"
  | "readSlackMessages"
  | "validateTrigger"
  | "installTrigger"
  | "deleteTrigger"
  | "listProjects"
  | "listConfigurationResources"
  | "listSetupResources"
  | "validateConfiguration"
  | "installConfiguration"
  | "dispatchManualRun"
  | "retryRun"
  | "issueEnrollmentToken";

export interface PublicOperationDefinition {
  id: PublicOperationId;
  method: "get" | "post" | "delete";
  path: string;
  scope: ApiKeyScope;
  requestSchema?:
    | typeof InstallConfigurationRequestSchema
    | typeof DispatchManualRunRequestSchema
    | typeof RetryRunRequestSchema
    | typeof RevokeDaemonRequestSchema
    | typeof TriggerYamlRequestSchema;
  querySchema?: typeof SlackChannelsQuerySchema | typeof SlackMessagesQuerySchema;
  pathSchema?: typeof DeleteTriggerPathSchema;
  successSchema:
    | typeof InstalledTriggerSchema
    | typeof DeletedTriggerSchema
    | typeof ValidatedTriggerSchema
    | typeof InstalledConfigurationSchema
    | typeof ValidatedConfigurationSchema
    | typeof ProjectListSchema
    | typeof TriggerListSchema
    | typeof ConfigurationResourcesSchema
    | typeof SetupResourcesSchema
    | typeof SlackChannelListSchema
    | typeof SlackMessageListSchema
    | typeof DispatchedManualRunSchema
    | typeof RetriedRunSchema
    | typeof EnrollmentTokenSchema
    | typeof RevokedDaemonSchema;
  successStatus: 200 | 201;
  resultMapping:
    | "trigger-validation"
    | "triggers"
    | "trigger-deletion"
    | "slack-channels"
    | "slack-messages"
    | "trigger-installation"
    | "projects"
    | "configuration-resources"
    | "setup-resources"
    | "validation"
    | "configuration"
    | "manual-run"
    | "run-retry"
    | "enrollment-token"
    | "daemon-revocation";
  summary: string;
  description: string;
  tag: "Triggers" | "Projects" | "Configurations" | "Runs" | "Daemons";
  responses: Readonly<Record<number, string>>;
  invoke(
    operations: PublicOperations,
    authorization: Parameters<PublicOperations["issueEnrollmentToken"]>[0],
    input: unknown,
  ): Promise<
    | ListProjectsResult
    | ListSlackChannelsResult
    | ListTriggersResult
    | ReadSlackMessagesResult
    | ValidateTriggerResult
    | InstallTriggerResult
    | DeleteTriggerResult
    | ListConfigurationResourcesResult
    | ListSetupResourcesResult
    | ValidateConfigurationResult
    | InstallConfigurationResult
    | DispatchManualRunResult
    | RetryRunResult
    | IssueEnrollmentTokenResult
    | RevokeDaemonResult
  >;
}

export const publicOperationManifest: readonly PublicOperationDefinition[] = [
  {
    id: "listTriggers",
    method: "get",
    path: "/api/v1/triggers",
    scope: "configuration:validate",
    successSchema: TriggerListSchema,
    successStatus: 200,
    resultMapping: "triggers",
    summary: "List triggers",
    description: "Lists active organization triggers with their deployable YAML documents.",
    tag: "Triggers",
    responses: {
      200: "The organization's active trigger documents.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The bearer credential lacks configuration:validate.",
      500: "The operation failed unexpectedly.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization) => operations.listTriggers(authorization),
  },
  {
    id: "listSlackChannels",
    method: "get",
    path: "/api/v1/slack/channels",
    scope: "configuration:validate",
    querySchema: SlackChannelsQuerySchema,
    successSchema: SlackChannelListSchema,
    successStatus: 200,
    resultMapping: "slack-channels",
    summary: "List Slack channels",
    description:
      "Lists channels the connected Slack bot can see. Trigger filters store the returned ids, not names.",
    tag: "Triggers",
    responses: {
      200: "Channels the Slack bot can see.",
      400: "The query string is malformed.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The bearer credential lacks configuration:validate, or Slack refused the token.",
      404: "Slack is not connected.",
      409: "More than one Slack connection exists and none was selected.",
      500: "The operation failed unexpectedly.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization, input) =>
      operations.listSlackChannels(authorization, SlackChannelsQuerySchema.parse(input)),
  },
  {
    id: "readSlackMessages",
    method: "get",
    path: "/api/v1/slack/messages",
    scope: "configuration:validate",
    querySchema: SlackMessagesQuerySchema,
    successSchema: SlackMessageListSchema,
    successStatus: 200,
    resultMapping: "slack-messages",
    summary: "Read Slack messages",
    description:
      "Reads recent messages in a channel the bot belongs to. channel may be a name or an id.",
    tag: "Triggers",
    responses: {
      200: "Recent messages in the channel.",
      400: "The query string is malformed.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The bearer credential lacks configuration:validate, or Slack refused the token.",
      404: "Slack is not connected, or no channel matches.",
      409: "More than one Slack connection or channel matches.",
      500: "The operation failed unexpectedly.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization, input) =>
      operations.readSlackMessages(authorization, SlackMessagesQuerySchema.parse(input)),
  },
  {
    id: "validateTrigger",
    method: "post",
    path: "/api/v1/triggers/validate",
    scope: "configuration:validate",
    requestSchema: TriggerYamlRequestSchema,
    successSchema: ValidatedTriggerSchema,
    successStatus: 200,
    resultMapping: "trigger-validation",
    summary: "Validate one trigger",
    description: "Validates one self-contained trigger against organization resources.",
    tag: "Triggers",
    responses: {
      200: "The trigger is valid.",
      400: "The JSON request is malformed.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The bearer credential lacks configuration:validate.",
      422: "The trigger YAML or referenced organization resource is invalid.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization, input) =>
      operations.validateTrigger(authorization, TriggerYamlRequestSchema.parse(input)),
  },
  {
    id: "installTrigger",
    method: "post",
    path: "/api/v1/triggers/install",
    scope: "configuration:install",
    requestSchema: TriggerYamlRequestSchema,
    successSchema: InstalledTriggerSchema,
    successStatus: 201,
    resultMapping: "trigger-installation",
    summary: "Install one trigger",
    description: "Creates or replaces an organization trigger by its YAML name.",
    tag: "Triggers",
    responses: {
      201: "The trigger revision is active.",
      400: "The JSON request is malformed.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The bearer credential lacks configuration:install.",
      422: "The trigger YAML or referenced organization resource is invalid.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization, input) =>
      operations.installTrigger(authorization, TriggerYamlRequestSchema.parse(input)),
  },
  {
    id: "deleteTrigger",
    method: "delete",
    path: "/api/v1/triggers/{name}",
    scope: "configuration:install",
    pathSchema: DeleteTriggerPathSchema,
    successSchema: DeletedTriggerSchema,
    successStatus: 200,
    resultMapping: "trigger-deletion",
    summary: "Delete one trigger",
    description:
      "Deletes an organization trigger by its YAML name. The trigger's stored runtime stops matching events and the next git sync drops its file.",
    tag: "Triggers",
    responses: {
      200: "The trigger no longer exists.",
      400: "The trigger name in the path is malformed.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The bearer credential lacks configuration:install.",
      404: "No trigger with that name exists in the credential's organization.",
      500: "The operation failed unexpectedly.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization, input) =>
      operations.deleteTrigger(authorization, DeleteTriggerPathSchema.parse(input)),
  },
  {
    id: "listProjects",
    method: "get",
    path: "/api/v1/projects",
    scope: "projects:read",
    successSchema: ProjectListSchema,
    successStatus: 200,
    resultMapping: "projects",
    summary: "List projects",
    description: "Lists active projects in the authenticated organization.",
    tag: "Projects",
    responses: {
      200: "The organization's active projects.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The bearer credential lacks projects:read.",
      500: "The operation failed unexpectedly.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization) => operations.listProjects(authorization),
  },
  {
    id: "listConfigurationResources",
    method: "get",
    path: "/api/v1/configuration-resources",
    scope: "configuration:validate",
    successSchema: ConfigurationResourcesSchema,
    successStatus: 200,
    resultMapping: "configuration-resources",
    summary: "List configuration resources",
    description:
      "Lists organization daemon and provider slugs that configuration validation resolves.",
    tag: "Configurations",
    responses: {
      200: "The organization's configuration resources.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The bearer credential lacks configuration:validate.",
      500: "The operation failed unexpectedly.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization) => operations.listConfigurationResources(authorization),
  },
  {
    id: "listSetupResources",
    method: "get",
    path: "/api/v1/setup-resources",
    scope: "configuration:validate",
    successSchema: SetupResourcesSchema,
    successStatus: 200,
    resultMapping: "setup-resources",
    summary: "List setup resources",
    description:
      "Lists provider-native identifiers and labels needed to author starter workflow filters.",
    tag: "Configurations",
    responses: {
      200: "The organization's setup resources.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The bearer credential lacks configuration:validate.",
      500: "The operation failed unexpectedly.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization) => operations.listSetupResources(authorization),
  },
  {
    id: "validateConfiguration",
    method: "post",
    path: "/api/v1/configurations/validate",
    scope: "configuration:validate",
    requestSchema: InstallConfigurationRequestSchema,
    successSchema: ValidatedConfigurationSchema,
    successStatus: 200,
    resultMapping: "validation",
    summary: "Validate configuration",
    description:
      "Resolves the deployment project and validates the same YAML, prompt-partial bundle, daemon, and provider resources as installation without creating a project, recording a revision, or changing active configuration.",
    tag: "Configurations",
    responses: {
      200: "The configuration is valid for the project.",
      400: "The JSON request is malformed or has invalid fields.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The bearer credential lacks configuration:validate.",
      404: "The project does not exist in the credential's organization.",
      422: "The YAML, supplied prompt partial bundle, or Hub configuration is invalid.",
      500: "The operation failed unexpectedly.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization, input) =>
      operations.validateConfiguration(
        authorization,
        InstallConfigurationRequestSchema.parse(input),
      ),
  },
  {
    id: "installConfiguration",
    method: "post",
    path: "/api/v1/configurations/install",
    scope: "configuration:install",
    requestSchema: InstallConfigurationRequestSchema,
    successSchema: InstalledConfigurationSchema,
    successStatus: 201,
    resultMapping: "configuration",
    summary: "Install and activate configuration",
    description:
      "Resolves or creates the deployment project, validates the complete canonical Hub bundle, records a configuration revision, and atomically activates it.",
    tag: "Configurations",
    responses: {
      201: "The new configuration revision is active.",
      400: "The JSON request is malformed or has invalid fields.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The bearer credential lacks configuration:install.",
      404: "The project does not exist in the credential's organization.",
      422: "The YAML, supplied prompt partial bundle, or Hub configuration is invalid.",
      500: "The operation failed unexpectedly.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization, input) =>
      operations.installConfiguration(
        authorization,
        InstallConfigurationRequestSchema.parse(input),
      ),
  },
  {
    id: "dispatchManualRun",
    method: "post",
    path: "/api/v1/manual-runs",
    scope: "runs:dispatch",
    requestSchema: DispatchManualRunRequestSchema,
    successSchema: DispatchedManualRunSchema,
    successStatus: 200,
    resultMapping: "manual-run",
    summary: "Dispatch a manual run",
    description:
      "Uses deliveryKey as caller-supplied request identity in the existing durable manual-event path.",
    tag: "Runs",
    responses: {
      200: "The durable manual event resolved to a run.",
      400: "The JSON request or trigger input is invalid.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The bearer credential lacks runs:dispatch or the actor is forbidden.",
      404: "The project, configuration, or manual trigger does not exist.",
      409: "The existing manual event path could not resolve a run.",
      500: "The operation failed unexpectedly.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization, input) =>
      operations.dispatchManualRun(authorization, DispatchManualRunRequestSchema.parse(input)),
  },
  {
    id: "retryRun",
    method: "post",
    path: "/api/v1/runs/retry",
    scope: "runs:dispatch",
    requestSchema: RetryRunRequestSchema,
    successSchema: RetriedRunSchema,
    successStatus: 200,
    resultMapping: "run-retry",
    summary: "Retry a run from its stored event",
    description:
      "Looks up the stored Slack event by delivery id and feeds it through the triggers again as a new delivery, so the run starts over with the thread as it is now. A run still in progress for that event is refused, and so is one that already succeeded unless force is true.",
    tag: "Runs",
    responses: {
      200: "The event was accepted again and the triggers were notified.",
      400: "The JSON request is malformed or has invalid fields.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The bearer credential lacks runs:dispatch.",
      404: "No stored event has that delivery id in the credential's organization.",
      409: "A run for that event is still in progress, or already succeeded.",
      422: "The stored event is not one the Hub can replay, or the replay was dropped.",
      500: "The operation failed unexpectedly.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization, input) =>
      operations.retryRun(authorization, RetryRunRequestSchema.parse(input)),
  },
  {
    id: "issueEnrollmentToken",
    method: "post",
    path: "/api/v1/daemons/enrollment-tokens",
    scope: "daemons:enroll",
    successSchema: EnrollmentTokenSchema,
    successStatus: 201,
    resultMapping: "enrollment-token",
    summary: "Issue a daemon enrollment token",
    description: "Returns a short-lived, single-use token for enrolling one daemon.",
    tag: "Daemons",
    responses: {
      201: "A short-lived enrollment token was issued.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The bearer credential lacks daemons:enroll.",
      500: "The operation failed unexpectedly.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization) => operations.issueEnrollmentToken(authorization),
  },
  {
    id: "revokeDaemon",
    method: "post",
    path: "/api/v1/daemons/revoke",
    scope: "daemons:enroll",
    requestSchema: RevokeDaemonRequestSchema,
    successSchema: RevokedDaemonSchema,
    successStatus: 200,
    resultMapping: "daemon-revocation",
    summary: "Revoke a daemon",
    description:
      "Revokes an offline daemon of the authenticated organization. A connected daemon has to revoke itself with its own credential, so a live process never loses its row behind its back.",
    tag: "Daemons",
    responses: {
      200: "The daemon is revoked.",
      400: "The JSON request is invalid.",
      401: "The bearer credential is missing, malformed, or revoked.",
      403: "The bearer credential lacks daemons:enroll.",
      404: "The daemon does not belong to this organization.",
      409: "The daemon is connected and has to revoke itself.",
      500: "The operation failed unexpectedly.",
      503: "Hub authentication or storage is unavailable.",
    },
    invoke: (operations, authorization, input) =>
      operations.revokeDaemon(authorization, RevokeDaemonRequestSchema.parse(input)),
  },
];

export function publicOperation(id: PublicOperationId): PublicOperationDefinition {
  const definition = publicOperationManifest.find((candidate) => candidate.id === id);
  if (definition === undefined) throw new Error(`unknown public operation: ${id}`);
  return definition;
}
