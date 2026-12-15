import { describe, expect, it } from "vite-plus/test";
import { parseEnvFileText, suggestedEnvKeyKind } from "./envFileText";

describe("env file text", () => {
  it("reads common dotenv values literally without resolving references", () => {
    expect(
      parseEnvFileText(
        [
          "# comment",
          "export MODE=production # note",
          "EMPTY=",
          'CONNECTION="a=b#fragment"',
          "EXPANSION=${MODE}",
          "MULTILINE='first",
          "second'",
          'ESCAPED="one\\ntwo\\"quoted\\""',
        ].join("\r\n"),
      ),
    ).toEqual({
      entries: [
        { name: "MODE", value: "production" },
        { name: "EMPTY", value: "" },
        { name: "CONNECTION", value: "a=b#fragment" },
        { name: "EXPANSION", value: "${MODE}" },
        { name: "MULTILINE", value: "first\nsecond" },
        { name: "ESCAPED", value: 'one\ntwo"quoted"' },
      ],
    });
  });

  it("reads backtick quotes literally, including fragments and multiline text", () => {
    expect(
      parseEnvFileText(
        [
          "CALLBACK_URL=`https://example.test/#done` # comment",
          "MULTILINE=`first\\n literal",
          "#second `",
          "NEXT=visible",
        ].join("\r\n"),
      ),
    ).toEqual({
      entries: [
        { name: "CALLBACK_URL", value: "https://example.test/#done" },
        { name: "MULTILINE", value: "first\\n literal\n#second " },
        { name: "NEXT", value: "visible" },
      ],
    });
  });

  it.each([
    ["A=1\nA=2", /Line 2.*line 1/],
    ["A=1\nnot an assignment", /Line 2.*NAME=value/],
    ['A=1\nBROKEN="PRIVATE_VALUE', /Line 2.*quotes/],
    ["A=1\nBROKEN=`PRIVATE_VALUE", /Line 2.*quotes/],
    ["A=1\nBROKEN=`PRIVATE_VALUE` trailing", /Line 2.*quotes/],
    ["PRIVATE_VALUE=" + "x".repeat(256 * 1024), /256 KiB/],
    ['QUOTES="a\'b\\"c`d"', /Line 1.*quotes/],
    ['RETURN="first\\rsecond"', /Line 1.*carriage returns/],
  ])("reports the line of an invalid paste", (input, error) => {
    const result = parseEnvFileText(input);
    expect(result.error).toMatch(error);
    expect(result.error).not.toContain("PRIVATE_VALUE");
    expect(result.entries).toBeUndefined();
  });

  it("accepts long key names and large values, which only the repository budget limits", () => {
    const name = "K".repeat(200);
    const value = "é".repeat(8 * 1024);
    expect(parseEnvFileText(`${name}=${value}`)).toEqual({ entries: [{ name, value }] });
  });

  it("suggests Secret using whole words in the name or a password in a URL", () => {
    for (const name of ["deploy_token", "CLIENT_SECRET", "DATABASE_PASSWORD", "API_KEY"]) {
      expect(suggestedEnvKeyKind(name, "value")).toBe("secret");
    }
    for (const name of ["API_BASE_URL", "KEYBOARD_LAYOUT", "TOKENIZER"]) {
      expect(suggestedEnvKeyKind(name, "https://example.test/path")).toBe("variable");
    }
    expect(suggestedEnvKeyKind("DATABASE_URL", "postgres://app:hunter22@db:5432/app")).toBe(
      "secret",
    );
    expect(suggestedEnvKeyKind("REDIS_URL", "redis://db:6379")).toBe("variable");
  });
});
