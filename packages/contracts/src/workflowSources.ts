import * as Schema from "effect/Schema";

const Id = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(191));
const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
export const WORKFLOW_LINEAR_CALLBACK_PATH = "/oauth/workflow-sources/linear/callback";
export const WorkflowSourceErrorCode = Schema.Literals([
  "not_configured",
  "conflict",
  "forbidden",
  "not_found",
  "invalid_input",
  "workspace_mismatch",
  "reconnect_required",
  "service_configuration",
  "refresh_in_progress",
  "rate_limited",
  "unavailable",
]);
export class WorkflowSourceError extends Schema.TaggedError<WorkflowSourceError>()(
  "WorkflowSourceError",
  {
    code: WorkflowSourceErrorCode,
    message: Schema.String,
    retryAt: Schema.optional(Schema.Number),
  },
  { httpApiStatus: 400 },
) {}
export const WorkflowSourceHealth = Schema.Struct({
  code: Schema.Literals([
    "healthy",
    "reconnect_required",
    "service_configuration",
    "unavailable",
    "rate_limited",
  ]),
  retryAt: Schema.NullOr(Schema.Number),
});
export type WorkflowSourceHealth = typeof WorkflowSourceHealth.Type;
export const WorkflowSource = Schema.Struct({
  connectionId: Id,
  organizationId: Id,
  applicationId: Id,
  workspaceId: Id,
  workspaceName: Schema.String,
  viewerName: Schema.String,
  canUpdateIssueStatus: Schema.optionalKey(Schema.Boolean),
  authorizationEpoch: Revision,
  status: Schema.Literals(["connected", "reconnect_required", "disconnected"]),
  health: WorkflowSourceHealth,
  delivery: Schema.Literals(["unverified", "verified"]),
});
export type WorkflowSource = typeof WorkflowSource.Type;
export const WorkflowSourceGrant = Schema.Struct({
  grantId: Id,
  connectionId: Id,
  organizationId: Id,
  repositoryId: Id,
  generation: Revision,
  revoked: Schema.Boolean,
});
export type WorkflowSourceGrant = typeof WorkflowSourceGrant.Type;
export const WorkflowSourceAttempt = Schema.Struct({
  attemptId: Id,
  connectionId: Schema.NullOr(Id),
  enableStatusUpdates: Schema.optionalKey(Schema.Boolean),
  expiresAt: Schema.Number,
  status: Schema.Literals(["pending", "exchanging", "connected", "cancelled", "failed"]),
  canResume: Schema.Boolean,
  error: Schema.NullOr(WorkflowSourceErrorCode),
});
export const WorkflowSourceOwner = Schema.Struct({
  configured: Schema.Boolean,
  applicationId: Schema.NullOr(Id),
  version: Revision,
  exchangeInProgress: Schema.Boolean,
  attempt: Schema.NullOr(WorkflowSourceAttempt),
  connections: Schema.Array(WorkflowSource),
  repositories: Schema.Array(
    Schema.Struct({
      repositoryId: Id,
      organizationId: Id,
      name: Schema.String,
      repositoryRemote: Schema.optionalKey(Schema.String),
    }),
  ),
  grants: Schema.Array(WorkflowSourceGrant),
  withdrawableGrants: Schema.Array(
    Schema.Struct({
      grantId: Id,
      connectionId: Id,
      repositoryName: Schema.NullOr(Schema.String),
      repositoryRemote: Schema.optionalKey(Schema.String),
    }),
  ),
});
export type WorkflowSourceOwner = typeof WorkflowSourceOwner.Type;
export const WorkflowRepositorySources = Schema.Struct({
  configured: Schema.Boolean,
  canAllow: Schema.Boolean,
  canManage: Schema.Boolean,
  exchangeInProgress: Schema.Boolean,
  sources: Schema.Array(Schema.Struct({ source: WorkflowSource, grant: WorkflowSourceGrant })),
  eligible: Schema.Array(
    Schema.Struct({ source: WorkflowSource, previousGrantId: Schema.NullOr(Id) }),
  ),
});
export type WorkflowRepositorySources = typeof WorkflowRepositorySources.Type;
export const BeginWorkflowSource = Schema.Struct({
  attemptId: Id,
  expectedVersion: Revision,
  connectionId: Schema.NullOr(Id),
  enableStatusUpdates: Schema.optionalKey(Schema.Boolean),
});
export const WorkflowSourceAuthorization = Schema.Struct({
  authorization: Schema.NullOr(
    Schema.Struct({ applicationId: Id, attemptId: Id, url: Schema.String }),
  ),
  owner: WorkflowSourceOwner,
});
export type WorkflowSourceAuthorization = typeof WorkflowSourceAuthorization.Type;
export const DisconnectWorkflowSource = Schema.Struct({
  connectionId: Id,
  expectedEpoch: Revision,
});
export const AllowWorkflowSource = Schema.Struct({
  connectionId: Id,
  grantId: Id,
  previousGrantId: Schema.NullOr(Id),
  expectedRepositoryRemote: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
  ),
});
export const WorkflowSourceMetadataQuery = Schema.Struct({
  grantId: Id,
  kind: Schema.Literals(["teams", "states", "labels"]),
  teamId: Schema.optional(Id),
  cursor: Schema.optional(Schema.String.check(Schema.isMaxLength(4096))),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
});
export type WorkflowSourceMetadataQuery = typeof WorkflowSourceMetadataQuery.Type;
export const WorkflowSourceMetadataPage = Schema.Struct({
  items: Schema.Array(Schema.Struct({ id: Id, name: Schema.String })),
  nextCursor: Schema.NullOr(Schema.String),
});
export type WorkflowSourceMetadataPage = typeof WorkflowSourceMetadataPage.Type;

export const WorkflowSourceHealthList = Schema.Struct({
  sources: Schema.Array(
    Schema.Struct({
      connectionId: Id,
      workspaceName: Schema.String,
      status: WorkflowSource.fields.status,
      health: WorkflowSourceHealth,
      delivery: Schema.Literals(["unverified", "verified"]),
    }),
  ),
});
export type WorkflowSourceHealthList = typeof WorkflowSourceHealthList.Type;

export const WorkflowSourceSelectionQuery = Schema.Struct({
  grantId: Id,
  teamId: Id,
  stateId: Schema.optional(Id),
  labelIds: Schema.Array(Id).check(Schema.isMaxLength(100)),
  statusUpdates: Schema.optionalKey(
    Schema.Struct({ inProgressStateId: Id, readyForReviewStateId: Id }),
  ),
});
export type WorkflowSourceSelectionQuery = typeof WorkflowSourceSelectionQuery.Type;
const SelectedItem = Schema.Struct({ id: Id, name: Schema.String });
export const WorkflowSourceSelection = Schema.Struct({
  authorizationEpoch: Revision,
  team: Schema.NullOr(SelectedItem),
  state: Schema.NullOr(SelectedItem),
  statusUpdates: Schema.optionalKey(
    Schema.Struct({
      inProgress: Schema.NullOr(SelectedItem),
      readyForReview: Schema.NullOr(SelectedItem),
    }),
  ),
  labels: Schema.Array(Schema.Struct({ ...SelectedItem.fields, teamId: Schema.NullOr(Id) })),
  issues: Schema.Array(
    Schema.Struct({
      field: Schema.Literals(["team", "state", "labels", "statusUpdates"]),
      message: Schema.String,
    }),
  ),
  // Whether the relay is configured to admit automatic runs for the connection.
  deliveryReady: Schema.Boolean,
});
export type WorkflowSourceSelection = typeof WorkflowSourceSelection.Type;
