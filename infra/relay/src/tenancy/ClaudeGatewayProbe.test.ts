import { describe, expect, it } from "@effect/vitest";
import {
  classifyClaudeGatewayProbe,
  parseClaudeGatewayBaseUrl,
  type ClaudeGatewayProbeOutcome,
} from "./ClaudeGatewayProbe.ts";

describe("parseClaudeGatewayBaseUrl", () => {
  it("keeps a path prefix and port, and drops trailing slashes", () => {
    expect(parseClaudeGatewayBaseUrl(" https://Gateway.Example.com/anthropic/// ")).toBe(
      "https://gateway.example.com/anthropic",
    );
    expect(parseClaudeGatewayBaseUrl("https://llm.example.com:8443/")).toBe(
      "https://llm.example.com:8443",
    );
    expect(parseClaudeGatewayBaseUrl("https://llm.example.com")).toBe("https://llm.example.com");
  });

  it.each([
    "http://gateway.example.com",
    "https://user:secret@gateway.example.com",
    "https://gateway.example.com/?region=eu",
    "https://gateway.example.com/?",
    "https://gateway.example.com/#top",
    "https://203.0.113.7",
    "https://10.0.0.8/v1",
    "https://2130706433",
    "https://[2001:db8::1]",
    "https://localhost:8443",
    "https://gateway.local",
    "https://gateway.internal",
    "https://metadata.google.internal./",
    "https://internal",
    "https://gateway",
    "not a url",
  ])("refuses %s", (input) => {
    expect(parseClaudeGatewayBaseUrl(input)).toBeNull();
  });
});

describe("classifyClaudeGatewayProbe", () => {
  const response = (status: number, body: string): ClaudeGatewayProbeOutcome => ({
    kind: "response",
    status,
    body,
  });
  const anthropicError = '{"type":"error","error":{"type":"not_found_error","message":"model"}}';

  it("accepts a message and the Anthropic errors that prove the token works", () => {
    expect(classifyClaudeGatewayProbe(response(200, '{"type":"message","content":[]}'))).toBeNull();
    for (const status of [400, 404, 429, 529])
      expect(classifyClaudeGatewayProbe(response(status, anthropicError))).toBeNull();
  });

  it("maps rejected tokens, unreachable gateways and wrong addresses", () => {
    expect(classifyClaudeGatewayProbe(response(401, anthropicError))).toBe("token_rejected");
    expect(classifyClaudeGatewayProbe(response(403, "<html>denied</html>"))).toBe("token_rejected");
    for (const kind of ["network", "timeout"] as const)
      expect(classifyClaudeGatewayProbe({ kind })).toBe("unreachable");
    expect(classifyClaudeGatewayProbe(response(302, ""))).toBe("unreachable");
    for (const outcome of [
      response(200, "<html>Welcome</html>"),
      response(200, '{"type":"completion"}'),
      response(404, "<html>Not found</html>"),
      response(500, anthropicError),
      response(400, '{"type":"error"}'),
    ])
      expect(classifyClaudeGatewayProbe(outcome)).toBe("unexpected_response");
  });
});
