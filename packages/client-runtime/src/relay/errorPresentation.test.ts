import {
  RelayAuthInvalidError,
  RelayMachineComputeUnavailableError,
  RelayTenancyConflictError,
} from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";

import {
  DPOP_CLOCK_HINT,
  DPOP_RETRY_HINT,
  DPOP_UNKNOWN_HINT,
  relayProtectedErrorMessage,
} from "./errorPresentation.ts";

describe("relayProtectedErrorMessage", () => {
  it("directs a missing VM's owner to recovery instead of retrying the command", () => {
    const error = new RelayTenancyConflictError({
      code: "tenancy_conflict",
      reason: "thread_vm_source_missing",
      traceId: "trace-missing-vm",
    });
    expect(relayProtectedErrorMessage(error)).toContain("VM controls for recovery");
  });
  it("explains that a VM thread starts by moving an uploaded local workspace", () => {
    const error = new RelayTenancyConflictError({
      code: "tenancy_conflict",
      reason: "thread_vm_move_required",
      traceId: "trace-vm-move",
    });
    expect(relayProtectedErrorMessage(error)).toBe(
      "Start a thread locally, then move it to a private VM to upload its workspace.",
    );
  });
  it("explains the retired provisioning route to older clients", () => {
    const error = new RelayMachineComputeUnavailableError({
      code: "machine_compute_unavailable",
      reason: "retired",
      traceId: "trace-retired",
    });
    expect(relayProtectedErrorMessage(error)).toContain("replaced by thread VMs");
    expect(relayProtectedErrorMessage(error)).toContain("cleanup on its original host");
  });
  it("presents clock skew as one possible cause when the relay omits the reason", () => {
    const error = new RelayAuthInvalidError({
      code: "auth_invalid",
      reason: "invalid_dpop",
      traceId: "trace-1",
    });

    expect(relayProtectedErrorMessage(error)).toBe(
      `Relay rejected the DPoP proof. ${DPOP_UNKNOWN_HINT}`,
    );
  });

  it("keeps the clock hint for a relay that confirms a time-window failure", () => {
    const error = new RelayAuthInvalidError({
      code: "auth_invalid",
      reason: "invalid_dpop",
      dpopFailureReason: "time_window",
      traceId: "trace-1",
    });

    expect(relayProtectedErrorMessage(error)).toContain(DPOP_CLOCK_HINT);
  });

  it("does not blame the clock when the relay identifies another proof failure", () => {
    const error = new RelayAuthInvalidError({
      code: "auth_invalid",
      reason: "invalid_dpop",
      dpopFailureReason: "key_mismatch",
      traceId: "trace-1",
    });

    expect(relayProtectedErrorMessage(error)).toBe(
      `Relay rejected the DPoP proof. ${DPOP_RETRY_HINT}`,
    );
  });

  it("preserves the existing message for other authentication failures", () => {
    const error = new RelayAuthInvalidError({
      code: "auth_invalid",
      reason: "invalid_bearer",
      traceId: "trace-1",
    });

    expect(relayProtectedErrorMessage(error)).toBe("Relay rejected the cloud session token.");
  });
});
