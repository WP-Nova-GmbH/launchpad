import { isEnvFileValue, RELAY_ENV_FILE_TOTAL_MAX_BYTES } from "@t3tools/contracts/relay";

const encoder = new TextEncoder();
type ParseResult =
  | { entries: ReadonlyArray<{ name: string; value: string }>; error?: never }
  | { error: string; entries?: never };

function readValue(lines: ReadonlyArray<string>, index: number, raw: string) {
  const quote = raw[0];
  if (quote !== '"' && quote !== "'" && quote !== "`") {
    return { value: raw.split("#", 1)[0]!.trimEnd(), lastLine: index };
  }

  let value = "";
  let line = raw.slice(1);
  for (let lastLine = index; lastLine < lines.length; lastLine++) {
    for (let offset = 0; offset < line.length; offset++) {
      const character = line.charAt(offset);
      if (character === quote) {
        const rest = line.slice(offset + 1).trimStart();
        return !rest || rest.startsWith("#") ? { value, lastLine } : null;
      }
      if (quote === '"' && character === "\\" && offset + 1 < line.length) {
        const escape = line.charAt(offset + 1);
        switch (escape) {
          case "n":
            value += "\n";
            break;
          case "r":
            value += "\r";
            break;
          case "t":
            value += "\t";
            break;
          case '"':
          case "\\":
            value += escape;
            break;
          default:
            value += "\\" + escape;
        }
        offset++;
      } else {
        value += character;
      }
    }
    value += "\n";
    line = lines[lastLine + 1] ?? "";
  }
  return null;
}

/** Reads dotenv text into keys. Errors name lines, never values. */
export function parseEnvFileText(input: string): ParseResult {
  // More than the repository's whole budget could never be saved.
  if (
    input.length > RELAY_ENV_FILE_TOTAL_MAX_BYTES ||
    encoder.encode(input).byteLength > RELAY_ENV_FILE_TOTAL_MAX_BYTES
  ) {
    return { error: "Paste no more than 256 KiB of .env text." } as const;
  }

  const lines = input.split(/\r\n|\n|\r/u);
  const firstLine = new Map<string, number>();
  const entries: Array<{ name: string; value: string }> = [];
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!.trimStart();
    if (!line || line.startsWith("#")) continue;

    const assignment = /^(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*([\s\S]*)$/u.exec(
      line,
    );
    if (!assignment) {
      return { error: `Line ${index + 1}: expected NAME=value.` } as const;
    }
    const [, name, raw] = assignment;
    if (!name || raw === undefined) {
      return { error: `Line ${index + 1}: expected NAME=value.` } as const;
    }
    const duplicate = firstLine.get(name);
    if (duplicate !== undefined) {
      return { error: `Line ${index + 1}: duplicates the key on line ${duplicate}.` } as const;
    }
    const parsed = readValue(lines, index, raw);
    if (!parsed) {
      return { error: `Line ${index + 1}: check the value's quotes.` } as const;
    }
    if (!isEnvFileValue(parsed.value)) {
      return {
        error: `Line ${index + 1}: the value must use at most two kinds of quotes and contain no carriage returns.`,
      } as const;
    }
    firstLine.set(name, index + 1);
    entries.push({ name, value: parsed.value });
    index = parsed.lastLine;
  }
  // Text with only blank lines and comments has no entries; each caller says what that means.
  return { entries };
}

/** Secret for credential-like names and for URLs that carry a password, such as DATABASE_URL. */
export function suggestedEnvKeyKind(name: string, value: string): "variable" | "secret" {
  return /(?:^|_)(?:SECRET|TOKEN|PASSWORD|PASSWD|KEY|CREDENTIALS?)(?:_|$)/iu.test(name) ||
    /^[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@/iu.test(value)
    ? "secret"
    : "variable";
}
