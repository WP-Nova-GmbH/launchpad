import type { GithubAppNotConfigured, GithubRequestFailed } from "../tenancy/GithubApp.ts";
import { relayInternalErrorResponse } from "./Api.ts";
import { tenancyConflict, tenancyForbidden, tenancyNotFound } from "./tenancyErrors.ts";

export const githubTokenFailure = (error: GithubAppNotConfigured | GithubRequestFailed) => {
  if (error._tag === "GithubAppNotConfigured") return tenancyNotFound("github_app_not_configured");
  if (
    error.operation === "sign-app-token" ||
    (error.operation === "mint-token" && error.status === 401)
  )
    return tenancyConflict("github_app_credentials_rejected");
  if (error.operation !== "mint-token" || error.rateLimited)
    return relayInternalErrorResponse("upstream_unavailable");
  if (error.permissionDenied || error.status === 403 || error.status === 422)
    return tenancyForbidden("no_repository_access");
  if (error.status === 404) return tenancyNotFound("github_installation_not_found");
  return relayInternalErrorResponse("upstream_unavailable");
};
