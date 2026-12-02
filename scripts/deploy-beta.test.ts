import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { afterEach, describe, expect, it } from "vite-plus/test";

const helper = NodeURL.fileURLToPath(new URL("../infra/beta/relay-deploy.sh", import.meta.url));
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) NodeFS.rmSync(directory, { recursive: true });
});

function fixture() {
  const cwd = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "launchpad-beta-test-"));
  directories.push(cwd);
  return cwd;
}

function runHelper(cwd: string, script: string, ...args: string[]) {
  return NodeChildProcess.spawnSync(
    "bash",
    [
      "-euc",
      `set -o pipefail
source "$1"
shift
${script}`,
      "bash",
      helper,
      ...args,
    ],
    { cwd, encoding: "utf8" },
  );
}

describe("beta deployment", () => {
  it("reuses the runner across desktop-only revisions and invalidates it for packaged changes", () => {
    const cwd = fixture();
    const git = (...args: string[]) =>
      NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    git("init", "--quiet");
    const hash = () => {
      git("add", ".");
      const result = runHelper(cwd, 'runner_source_fingerprint "$1"', git("write-tree"));
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      return result.stdout.trim();
    };
    const write = (file: string, contents: string) => {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(cwd, file)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(cwd, file), contents);
    };
    write("apps/server/src/runner.ts", "baseline");
    const original = hash();
    expect(original).toMatch(/^[a-f0-9]{64}$/u);
    write("apps/desktop/src/signing.ts", "desktop fix");
    expect(hash()).toBe(original);
    write("apps/desktop/package.json", "license input changed");
    const next = hash();
    expect(next).not.toBe(original);
    write("apps/server/src/runner.ts", "runner fix");
    const updatedRunner = hash();
    expect(updatedRunner).not.toBe(next);
    write("infra/e2b/workflow-model-proof.py", "model check changed");
    const updatedProof = hash();
    expect(updatedProof).not.toBe(updatedRunner);
    write("native/libghostty-vt/LICENSE", "web notice changed");
    expect(hash()).not.toBe(updatedProof);
  });

  it.each([
    ["rejected", "restarted", true],
    ["committed", "rollback could not be verified", false],
    ["still-running", "rollback could not be verified", false],
  ])("handles a %s migration without guessing at rollback", (outcome, message, restored) => {
    const cwd = fixture();
    const result = runHelper(
      cwd,
      `
outcome=$1
die() { printf '%s\\n' "$*" >&2; exit 1; }
beta_compose() {
  case "$1" in
    ps) printf 'old-relay\\n' ;;
    stop) printf 'stopped %s\\n' "$2" >> events ;;
    run)
      IFS= read -r url
      [[ "$url" == 'private database URL' ]] || return 99
      printf 'migration started\\n' >> events
      return 1
      ;;
    *) return 99 ;;
  esac
}
relay_migration_fingerprint() {
  if [[ "$outcome" == committed && -f events ]]; then
    printf 'cccccccccccccccccccccccccccccccc\\n'
  else
    printf 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\\n'
  fi
}
sudo() {
  case "$*" in
    '-n docker ps -aq --filter name=^/launchpad-beta-relay-migrate$') ;;
    '-n docker ps -q --filter name=^/launchpad-beta-relay-migrate$')
      if [[ "$outcome" == still-running ]]; then printf 'active-migration\\n'; fi
      ;;
    '-n docker start old-relay') printf 'restarted old-relay\\n' >> events ;;
    *) return 99 ;;
  esac
}
migrate_beta_relay 'private database URL'
`,
      outcome,
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(result.stderr).not.toContain("private database URL");
    expect(NodeFS.readFileSync(NodePath.join(cwd, "events"), "utf8")).toBe(
      `stopped relay\nmigration started\n${restored ? "restarted old-relay\n" : ""}`,
    );
  });

  it("retires only superseded beta relay tags without containers", () => {
    const current = `launchpad-beta-relay:${"a".repeat(40)}`;
    const inactive = `launchpad-beta-relay:${"b".repeat(40)}`;
    const retained = `launchpad-beta-relay:${"c".repeat(40)}`;
    const result = runHelper(
      fixture(),
      `
current=$1 inactive=$2 retained=$3
sudo() {
  case "$*" in
    '-n docker image ls --format {{.Repository}}:{{.Tag}} launchpad-beta-relay')
      printf '%s\\n' "$current" "$inactive" "$retained" launchpad-beta-relay:beta launchpad-beta-relay:custom unrelated:beta
      ;;
    "-n docker ps -aq --filter ancestor=$retained") printf 'stopped-container\\n' ;;
    "-n docker ps -aq --filter ancestor=$inactive"|'-n docker ps -aq --filter ancestor=launchpad-beta-relay:beta') ;;
    '-n docker image rm --no-prune '* ) printf '%s\\n' "$6" ;;
    *) return 99 ;;
  esac
}
retire_beta_relay_images "$current"
`,
      current,
      inactive,
      retained,
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual([inactive, "launchpad-beta-relay:beta"]);
  });
});
