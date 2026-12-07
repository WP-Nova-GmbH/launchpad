import { describe, expect, it } from "@effect/vitest";
import type { RelayClaudeVmGateway } from "@t3tools/contracts/relay";
import {
  gatewayRequestHeaders,
  healthWrite,
  observeGatewayResponse,
  relayAnswer,
  vmResponseHeaders,
  type ClaudeVmGatewayRelayAnswer,
  type GatewayObservation,
} from "./ClaudeVmGatewayAnswers.ts";

const bodyOf = (answer: ClaudeVmGatewayRelayAnswer) => {
  const response = relayAnswer(answer);
  if (response.body._tag !== "Uint8Array") throw new Error("expected a JSON body");
  return JSON.parse(new TextDecoder().decode(response.body.body));
};

describe("Claude gateway relay answers", () => {
  it.each([
    ["pass_invalid", 401, "authentication_error", undefined],
    ["binding_gone", 400, "invalid_request_error", "false"],
    ["disconnected", 400, "invalid_request_error", "false"],
    ["token_rejected", 400, "invalid_request_error", "false"],
    ["unreachable", 502, "api_error", undefined],
    ["relay_failed", 500, "api_error", undefined],
    ["too_large", 413, "request_too_large", "false"],
    ["not_found", 404, "not_found_error", "false"],
  ] as const)("answers %s with %i %s", (answer, status, type, retry) => {
    const response = relayAnswer(answer);
    expect(response.status).toBe(status);
    expect(response.headers["x-should-retry"]).toBe(retry);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(bodyOf(answer)).toEqual({ type: "error", error: { type, message: expect.any(String) } });
  });

  it("names the admin action in the messages a user cannot fix with a new pass", () => {
    expect(bodyOf("disconnected").error.message).toContain("reconnect");
    expect(bodyOf("token_rejected").error.message).toContain("replace it in Claude for VMs");
  });
});

describe("Claude gateway health from live traffic", () => {
  it.each([
    [{ kind: "response", status: 200 }, "ok"],
    [{ kind: "response", status: 204 }, "ok"],
    [{ kind: "response", status: 401 }, "token_rejected"],
    [{ kind: "response", status: 403 }, "other"],
    [{ kind: "response", status: 429 }, "other"],
    [{ kind: "response", status: 529 }, "other"],
    [{ kind: "response", status: 302 }, "other"],
    [{ kind: "network" }, "unreachable"],
  ] as const)("observes %o as %s", (outcome, observed) => {
    expect(observeGatewayResponse(outcome)).toBe(observed);
  });

  const connected = { status: "connected", errorCode: null } as const;
  const failing = (errorCode: NonNullable<RelayClaudeVmGateway["errorCode"]>) =>
    ({ status: "failing", errorCode }) as const;
  it.each<
    [
      Pick<RelayClaudeVmGateway, "status" | "errorCode">,
      GatewayObservation,
      ReturnType<typeof healthWrite>,
    ]
  >([
    [connected, "ok", undefined],
    [failing("token_rejected"), "ok", { errorCode: null }],
    [failing("unreachable"), "ok", { errorCode: null }],
    [failing("unexpected_response"), "ok", { errorCode: null }],
    [connected, "token_rejected", { errorCode: "token_rejected" }],
    [failing("unreachable"), "token_rejected", { errorCode: "token_rejected" }],
    [failing("token_rejected"), "token_rejected", undefined],
    [connected, "unreachable", { errorCode: "unreachable" }],
    [failing("token_rejected"), "unreachable", { errorCode: "unreachable" }],
    [failing("unreachable"), "unreachable", undefined],
    [connected, "other", undefined],
    [failing("token_rejected"), "other", undefined],
  ])("from %o after %s writes %o", (stored, observed, write) => {
    expect(healthWrite(stored, observed)).toEqual(write);
  });
});

describe("Claude gateway header allowlists", () => {
  it("forwards only the allowed request headers and replaces credentials with the token", () => {
    expect(
      gatewayRequestHeaders(
        {
          "content-type": "application/json",
          accept: "text/event-stream",
          "user-agent": "claude-cli/2.1.337",
          "anthropic-version": "2023-06-01",
          "anthropic-beta": "interleaved-thinking",
          "anthropic-dangerous-direct-browser-access": "true",
          "x-claude-code-session-id": "session",
          authorization: "Bearer pass",
          "x-api-key": "pass",
          cookie: "session=1",
          forwarded: "for=10.0.0.1",
          "x-forwarded-for": "10.0.0.1",
          "cf-connecting-ip": "10.0.0.1",
          traceparent: "00-trace-span-01",
          "content-length": "12",
          "x-app": "cli",
          "x-stainless-lang": "js",
        },
        "gateway-token",
      ),
    ).toEqual({
      "content-type": "application/json",
      accept: "text/event-stream",
      "user-agent": "claude-cli/2.1.337",
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "interleaved-thinking",
      "anthropic-dangerous-direct-browser-access": "true",
      "x-claude-code-session-id": "session",
      authorization: "Bearer gateway-token",
      "x-api-key": "gateway-token",
    });
  });

  it("returns only the allowed response headers and never caches", () => {
    expect(
      vmResponseHeaders({
        "content-type": "text/event-stream",
        "retry-after": "3",
        "x-should-retry": "true",
        "request-id": "req_1",
        "anthropic-ratelimit-requests-remaining": "9",
        "content-encoding": "gzip",
        "content-length": "120",
        "set-cookie": "gateway=1",
        "x-api-key": "gateway-token",
        "cache-control": "max-age=60",
        server: "gateway",
      }),
    ).toEqual({
      "content-type": "text/event-stream",
      "retry-after": "3",
      "x-should-retry": "true",
      "request-id": "req_1",
      "anthropic-ratelimit-requests-remaining": "9",
      "cache-control": "no-store",
    });
  });
});
