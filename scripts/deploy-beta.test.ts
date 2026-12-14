// @effect-diagnostics nodeBuiltinImport:off - Runs the beta deploy shell helper against temporary directories.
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
  it.each([
    ["16777216", "16777216", 0, ""],
    ["10485760", "16777216", 1, "templates. Available: 10240 MiB. Shortfall: 6144 MiB."],
    ["10485760", "5242880", 1, "build-cache. Available: 5120 MiB. Shortfall: 11264 MiB."],
    ["16777216", "-", 1, "Could not measure free space on /var/lib/e2b/storage/build-cache"],
  ] as const)(
    "checks both E2B build filesystems (%s, %s KiB available)",
    (templates, cache, status, message) => {
      const result = runHelper(
        fixture(),
        `
die() { printf '%s\\n' "$*" >&2; exit 1; }
templates=$1 cache=$2
sudo() {
  case "$*" in
    "-n env LC_ALL=C df -Pk /var/lib/e2b/storage/templates") available=$templates ;;
    "-n env LC_ALL=C df -Pk /var/lib/e2b/storage/build-cache") available=$cache ;;
    *) return 1 ;;
  esac
  printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n'
  printf '/dev/data 99999999 0 %s 0%% /var/lib/e2b\\n' "$available"
}
require_runner_build_space
`,
        templates,
        cache,
      );
      expect(result.status).toBe(status);
      if (status === 0) expect(result.stderr).toBe("");
      else expect(result.stderr).toContain(message);
    },
  );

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

  it("stages only rollout-owned settings and keeps the previous configuration byte-for-byte", () => {
    const cwd = fixture();
    const provisioned = "DEV_RELAY_DEPLOYMENT_ID=before\nDEV_RELAY_DATABASE_URL=fake-secret\n";
    const runner =
      "E2B_TEMPLATE_REF=old\nE2B_HOST_ADDRESSES=private,public\nE2B_TEMPLATE_BUILD_ID=old-id\nE2B_WORKFLOW_MODEL_PROOF={}\nE2B_MAX_RUNNING_VMS=7";
    NodeFS.writeFileSync(NodePath.join(cwd, "provisioned.env"), provisioned);
    NodeFS.writeFileSync(NodePath.join(cwd, "runner.env"), runner);
    const result = runHelper(
      cwd,
      `
source "$1"
rollout_dir=$PWD
deployment_id=after template_ref=new build_id=new-id model_proof='{"build":"new"}'
sudo() { shift; "$@"; }
stage_existing_settings
`,
      NodePath.join(NodePath.dirname(helper), "update-existing.sh"),
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(NodeFS.readFileSync(NodePath.join(cwd, "provisioned.env"), "utf8")).toBe(provisioned);
    expect(NodeFS.readFileSync(NodePath.join(cwd, "runner.env"), "utf8")).toBe(runner);
    expect(NodeFS.readFileSync(NodePath.join(cwd, "new-provisioned.env"), "utf8")).toBe(
      provisioned.replace("=before", "=after"),
    );
    expect(NodeFS.readFileSync(NodePath.join(cwd, "new-runner.env"), "utf8")).toBe(
      runner
        .replace("=old\n", "=new\n")
        .replace("=old-id", "=new-id")
        .replace("={}", '={"build":"new"}'),
    );
  });

  it("pins the existing-host mode to an explicit full SHA before host checks", () => {
    const script = NodeURL.fileURLToPath(new URL("./deploy-beta.sh", import.meta.url));
    for (const argv of [[], ["--revision", "main"], ["--revision", "deadbeef"]]) {
      const result = NodeChildProcess.spawnSync("bash", [script, "--update-existing", ...argv], {
        encoding: "utf8",
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("full commit SHA");
    }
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

  it.each(["restored", "public route unavailable", "schema changed"])(
    "handles a failed relay switch when the outcome is %s",
    (outcome) => {
      const cwd = fixture();
      const backup = NodePath.join(cwd, ".relay-update");
      NodeFS.mkdirSync(backup);
      for (const name of ["runner.env", "provisioned.env"]) {
        NodeFS.writeFileSync(NodePath.join(backup, name), "previous");
        NodeFS.writeFileSync(NodePath.join(cwd, name), "candidate");
      }
      const result = runHelper(
        cwd,
        `
source "$1"
outcome=$2
state_dir=$PWD rollout_dir=$PWD/.relay-update switch_started=true compute_ids=compute
previous_image=old previous_image_id=old-image old_deployment_id=public-old
postgres_id=postgres tunnel_id=tunnel before_migrations=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
relay_migration_fingerprint() {
  if [[ "$outcome" == "schema changed" ]]; then echo bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb; else echo "$before_migrations"; fi
}
running_beta_service() { echo "$1"; }
verify_existing_compute() { echo compute; }
sudo() {
  shift
  case "$1 $2" in
    'docker ps') return 0 ;;
    'docker image') echo old-image ;;
    'mv -fT') mv "$4" "$5" ;;
    *) "$@" ;;
  esac
}
beta_compose() { [[ "$relay_image" == old ]] && echo "$*" >> events; }
verify_public_beta_health() { echo "$1" >> events; [[ "$outcome" == restored ]]; }
sudo_refresh=mock
kill() { :; }
trap finish_existing_update EXIT
exit 1
`,
        NodePath.join(NodePath.dirname(helper), "update-existing.sh"),
        outcome,
      );
      expect(result.status).toBe(1);
      expect(NodeFS.existsSync(backup)).toBe(outcome !== "restored");
      const events = NodePath.join(cwd, "events");
      if (outcome === "schema changed") {
        expect(NodeFS.existsSync(events)).toBe(false);
        expect(NodeFS.readFileSync(NodePath.join(cwd, "runner.env"), "utf8")).toBe("candidate");
      } else {
        expect(NodeFS.readFileSync(events, "utf8")).toBe(
          "up -d --no-deps --wait --wait-timeout 90 relay\npublic-old\n",
        );
        expect(NodeFS.readFileSync(NodePath.join(cwd, "runner.env"), "utf8")).toBe("previous");
      }
    },
  );
});
