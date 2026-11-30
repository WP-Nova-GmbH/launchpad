import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";
import type { ThreadVmRepositoryCredentialError } from "./ThreadVmRepositoryCredentials.ts";

export interface OrganizationGithubCredential {
  readonly token: string;
  readonly expiresAt: DateTime.Utc;
  readonly accountLogin: string;
}

export class OrganizationSourceControlCredentials extends Context.Service<
  OrganizationSourceControlCredentials,
  {
    /**
     * A usable installation token, or null when this environment is not an
     * enrolled agent executor, its organization has not connected GitHub, or
     * the relay could not be reached. Null means "behave as before": the
     * caller keeps whatever ambient credentials the machine has.
     */
    readonly github: Effect.Effect<OrganizationGithubCredential | null>;
    /** Present in an enrolled private thread VM; takes precedence over every broad credential. */
    readonly threadVm: {
      readonly github: Effect.Effect<Redacted.Redacted<string>, ThreadVmRepositoryCredentialError>;
    } | null;
  }
>()("t3/relay/OrganizationSourceControlCredentialService/OrganizationSourceControlCredentials") {}

/** No organization behind this process: tests, and tooling that never runs as an executor. */
export const layerNone = Layer.succeed(
  OrganizationSourceControlCredentials,
  OrganizationSourceControlCredentials.of({ github: Effect.succeed(null), threadVm: null }),
);
