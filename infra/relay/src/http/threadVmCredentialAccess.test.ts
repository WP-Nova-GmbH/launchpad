import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import { threadVmCredentialAllows } from "./threadVmCredentialAccess.ts";

const principal = {
  environmentId: "vm-env",
  threadVm: {
    allocationId: "allocation",
    threadId: ThreadId.make("private-thread"),
    repositoryId: "repo",
    generation: 2,
  },
};
const path = "/v1/environments/vm-env/threads/private-thread";
const workflowVmRoutes = [
  "attempt",
  "review-secrets",
  "publishing",
  "follow-up/ready",
  "follow-up/environment",
  "follow-up-publishing",
];

describe("thread VM credential HTTP boundary", () => {
  it.each([
    "backup-source",
    "backup-source/freeze",
    "backup-source/cancel",
    "backup-source/activate",
    "final-save/activate",
  ])("permits %s only for the assigned thread", (route) => {
    const url = `${path}/${route}`;
    expect(threadVmCredentialAllows(principal, "POST", url)).toBe(true);
    expect(threadVmCredentialAllows(principal, "GET", url)).toBe(false);
    expect(threadVmCredentialAllows(principal, "POST", `${url}/extra`)).toBe(false);
    expect(threadVmCredentialAllows(principal, "POST", url.replace("vm-env", "another-env"))).toBe(
      false,
    );
    expect(
      threadVmCredentialAllows(principal, "POST", url.replace("private-thread", "another-thread")),
    ).toBe(false);
  });

  it.each(workflowVmRoutes)(
    "permits workflow VM %s only for the assigned workflow thread",
    (action) => {
      const workflowThreadId = ThreadId.make(`workflow:${"a".repeat(64)}`);
      const workflowPrincipal = {
        ...principal,
        threadVm: { ...principal.threadVm, threadId: workflowThreadId },
      };
      const url = `/v1/environments/vm-env/threads/${encodeURIComponent(workflowThreadId)}/workflow/${action}`;
      expect(threadVmCredentialAllows(workflowPrincipal, "POST", url)).toBe(true);
      for (const method of ["GET", "PUT", "DELETE"])
        expect(threadVmCredentialAllows(workflowPrincipal, method, url)).toBe(false);
      for (const forbidden of [
        url.replace("vm-env", "another-env"),
        url.replace(encodeURIComponent(workflowThreadId), "another-thread"),
        url + "/extra",
        url + "/",
        url.replace(/\/([^/]+)$/u, "%2F$1"),
        url.replace(`/workflow/${action}`, "/workflow/another"),
      ])
        expect(threadVmCredentialAllows(workflowPrincipal, "POST", forbidden)).toBe(false);
    },
  );

  it("permits only the assigned thread's command/history/work protocol", () => {
    for (const action of [
      "publishing",
      "follow-up/ready",
      "follow-up/environment",
      "follow-up-publishing",
    ]) {
      expect(threadVmCredentialAllows(principal, "POST", path + "/workflow/" + action)).toBe(false);
    }
    expect(threadVmCredentialAllows(principal, "POST", path + "/credentials/github")).toBe(true);
    expect(threadVmCredentialAllows(principal, "POST", path + "/skills")).toBe(true);
    expect(threadVmCredentialAllows(principal, "GET", path + "/skills")).toBe(false);
    expect(threadVmCredentialAllows(principal, "POST", path + "/credentials/codex")).toBe(true);
    expect(threadVmCredentialAllows(principal, "POST", path + "/credentials/claude")).toBe(true);
    expect(threadVmCredentialAllows(principal, "GET", path + "/credentials/claude")).toBe(false);
    expect(threadVmCredentialAllows(principal, "POST", path + "/provider-auth/source")).toBe(true);
    expect(threadVmCredentialAllows(principal, "POST", path + "/repository/binding")).toBe(true);
    expect(threadVmCredentialAllows(principal, "POST", path + "/history")).toBe(true);
    expect(threadVmCredentialAllows(principal, "POST", path + "/final-save")).toBe(true);
    expect(threadVmCredentialAllows(principal, "POST", path + "/pause")).toBe(true);
    expect(threadVmCredentialAllows(principal, "POST", path + "/pause/freeze")).toBe(true);
    expect(threadVmCredentialAllows(principal, "POST", path + "/pause/activate")).toBe(true);
    expect(threadVmCredentialAllows(principal, "POST", path + "/pause/cancel")).toBe(true);
    expect(threadVmCredentialAllows(principal, "POST", path + "/final-save/cancel")).toBe(true);
    expect(threadVmCredentialAllows(principal, "POST", path + "/final-save/freeze")).toBe(true);
    expect(threadVmCredentialAllows(principal, "POST", path + "/history/through")).toBe(true);
    expect(threadVmCredentialAllows(principal, "POST", path + "/endpoint/recover")).toBe(true);
    expect(threadVmCredentialAllows(principal, "POST", path + "/endpoint/release")).toBe(true);
    expect(threadVmCredentialAllows(principal, "POST", path + "/access/check")).toBe(true);
    expect(threadVmCredentialAllows(principal, "POST", path + "/setup/activate")).toBe(true);
    expect(threadVmCredentialAllows(principal, "POST", path + "/commands/ack")).toBe(true);
    expect(threadVmCredentialAllows(principal, "POST", path + "/work/admit")).toBe(true);
    for (const forbidden of [
      "/v1/environments/vm-env/threads/another-thread/history",
      "/v1/environments/another-env/threads/private-thread/history",
      "/v1/environments/vm-env/provider-accounts",
      "/v1/environments/vm-env/jobs",
      "/v1/organization/skills",
      "/v1/environments/vm-env/skills",
      path.replace("private-thread", "another-thread") + "/skills",
      path.replace("vm-env", "another-env") + "/skills",
      path + "/skills/extra",
      path + "/repository/binding/extra",
      path + "/repository/another",
      path + "/credentials/provider-accounts",
      path + "/credentials/github/extra",
      path + "/credentials/codex/extra",
      path + "/credentials/codex/refresh",
      path + "/credentials/claude/extra",
      path.replace("private-thread", "another-thread") + "/credentials/claude",
      path + "/provider-auth/source/extra",
      path.replace("private-thread", "another-thread") + "/credentials/codex",
      path.replace("vm-env", "another-env") + "/provider-auth/source",
      path + "/history/extra",
      path + "/final-save/delete",
      path + "/pause/activate/extra",
      path + "/pause/cancel/extra",
      path + "/final-save/cancel/extra",
      path + "/pause/freeze/extra",
      "/v1/environments/vm-env/threads/another-thread/pause",
      path + "/final-save/freeze/extra",
      "/v1/environments/vm-env/threads/another-thread/final-save",
      path + "/setup/activate/extra",
      path + "/setup/reset",
      path + "/endpoint/recover/extra",
      path + "/endpoint/configure",
      path + "/access/check/extra",
      path + "/access/grant",
      path + "/commands/ack/",
      path + "/work%2Fadmit",
      path + "/history/%zz",
      path + "/../../provider-accounts",
    ])
      expect(threadVmCredentialAllows(principal, "POST", forbidden)).toBe(false);
    expect(threadVmCredentialAllows(principal, "GET", path + "/history")).toBe(false);
    expect(threadVmCredentialAllows(principal, "PUT", path + "/provider-auth/source")).toBe(false);
    expect(
      threadVmCredentialAllows(
        principal,
        "POST",
        "/v1/organization/codex-vm-connection/disconnect",
      ),
    ).toBe(false);
  });
});

it("permits streamed checkpoints and moves only for the assigned thread", () => {
  const id = "00000000-0000-4000-8000-000000000001";
  expect(threadVmCredentialAllows(principal, "POST", "/v1/environments/vm-env/thread-moves")).toBe(
    true,
  );
  expect(threadVmCredentialAllows(principal, "POST", path + "/checkpoints/native")).toBe(true);
  expect(threadVmCredentialAllows(principal, "POST", path + "/checkpoints/attachments")).toBe(true);
  expect(threadVmCredentialAllows(principal, "PUT", path + "/artifacts/" + id)).toBe(true);
  expect(
    threadVmCredentialAllows(principal, "GET", path + "/moves/" + id + "/artifacts/" + id),
  ).toBe(true);
  for (const action of [
    "",
    "/begin",
    "/encoding",
    "/freeze",
    "/failed",
    "/progress",
    "/publish",
    "/ready",
    "/commit",
    "/activate",
    "/abort",
  ])
    expect(threadVmCredentialAllows(principal, "POST", path + "/moves/" + id + action)).toBe(true);
  for (const [method, url] of [
    ["POST", path + "/moves/" + id + "/removed"],
    ["GET", path + "/moves/" + id + "/encoding"],
    ["PUT", path + "/moves/" + id + "/encoding"],
    ["POST", path + "/moves/" + id + "/encoding/extra"],
    ["POST", path + "/moves/" + id + "/encoding/"],
    ["POST", path.replace("vm-env", "another-env") + "/moves/" + id + "/encoding"],
    ["POST", path.replace("private-thread", "another-thread") + "/moves/" + id + "/encoding"],
    ["POST", path + "/moves/" + id + "/reset"],
    ["POST", path + "/moves/" + id + "/failed/extra"],
    ["POST", path + "/moves/" + id + "/progress/extra"],
    ["GET", path + "/moves/" + id + "/progress"],
    ["POST", path.replace("private-thread", "another-thread") + "/moves/" + id + "/progress"],
    ["POST", path + "/moves/bad/failed"],
    ["GET", path + "/moves/" + id + "/failed"],
    ["POST", path.replace("vm-env", "another-env") + "/moves/" + id + "/failed"],
    ["POST", path.replace("private-thread", "another-thread") + "/moves/" + id + "/failed"],
    ["POST", path + "/moves/bad/activate"],
    ["DELETE", path + "/artifacts/" + id],
    ["GET", path + "/artifacts/" + id],
    ["PUT", path + "/artifacts/not-a-uuid"],
    ["GET", path + "/moves/" + id + "/artifacts/" + id + "/extra"],
    ["POST", "/v1/environments/another-env/thread-moves"],
    ["GET", "/v1/environments/vm-env/thread-moves"],
    ["PUT", "/v1/environments/vm-env/threads/another-thread/artifacts/" + id],
    ["GET", path + "/moves/" + id + "/artifacts%2F" + id],
  ] as const)
    expect(threadVmCredentialAllows(principal, method, url)).toBe(false);
  for (const action of ["reopened", "reopen-blocked"]) {
    const url = `${path}/moves/${id}/${action}`;
    expect(threadVmCredentialAllows(principal, "POST", url)).toBe(true);
    expect(threadVmCredentialAllows(principal, "GET", url)).toBe(false);
    expect(threadVmCredentialAllows(principal, "POST", `${url}/extra`)).toBe(false);
    expect(threadVmCredentialAllows(principal, "POST", url.replace(id, "bad"))).toBe(false);
    expect(threadVmCredentialAllows(principal, "POST", url.replace("vm-env", "another-env"))).toBe(
      false,
    );
    expect(
      threadVmCredentialAllows(principal, "POST", url.replace("private-thread", "another-thread")),
    ).toBe(false);
  }
});

it("permits only this thread's exact restore discovery and UUID artifact paths", () => {
  const id = "00000000-0000-4000-8000-000000000001";
  expect(threadVmCredentialAllows(principal, "POST", path + "/restore")).toBe(true);
  expect(
    threadVmCredentialAllows(principal, "GET", path + "/restores/" + id + "/artifacts/" + id),
  ).toBe(true);
  for (const [method, url] of [
    ["GET", path + "/restore"],
    ["POST", path + "/restore/extra"],
    ["POST", path + "/restores/" + id + "/activate"],
    ["GET", path + "/restores/bad/artifacts/" + id],
    ["GET", path + "/restores/" + id + "/artifacts/bad"],
    ["GET", path + "/restores/" + id + "/artifacts/" + id + "/extra"],
    [
      "GET",
      path.replace("private-thread", "other-thread") + "/restores/" + id + "/artifacts/" + id,
    ],
  ] as const)
    expect(threadVmCredentialAllows(principal, method, url)).toBe(false);
});
