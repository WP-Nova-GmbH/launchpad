"""Exercise a migrated but unhealthy relay across independent deployment processes."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


BETA = Path(__file__).resolve().parent
ROLLOUT = r'''
source "$BETA/relay-deploy.sh"
source "$BETA/update-existing.sh"
die() { echo "$*" >&2; exit 1; }
rollout_dir="$state_dir/.relay-update"
config_path="$state_dir/beta.env"
config_digest=$(sha256sum < "$config_path")
revision=$(git rev-parse HEAD)
previous_relay=original previous_image=old previous_image_id=sha256:original
candidate_image_id="sha256:$revision"
database_url=test compute_ids=compute postgres_id=postgres tunnel_id=tunnel
build_id=new template_ref=runner:build-ab model_proof='{"buildId":"new"}' e2b_key=fake-team-key
max_running_vms=2 auto_pause_enabled=true prior_linear_admission=true
sudo_refresh=mock
kill() { :; }
running_beta_service() { if [[ $1 == relay ]]; then echo original; else echo "$1"; fi; }
verify_existing_compute() { echo compute; }
check_existing_settings() { :; }
write_state_file() { cat > "$state_dir/$1"; }
relay_migration_fingerprint() { cat "$state_dir/db"; }
migrate_beta_relay() {
  echo migration >> "$state_dir/events"
  printf '%032d\n' 2 > "$state_dir/db"
  if [[ $outcome == interrupted-after-migration ]]; then trap - EXIT; exit 88; fi
}
vp() {
  [[ $1 == env && $2 == exec && $3 == node && $4 == infra/relay/scripts/e2b-verify-runner.mjs &&
     $5 == runner:build-ab && $6 == new && $7 != "$XDG_CACHE_HOME/"* &&
     $(cat "$E2B_API_KEY_FILE") == fake-team-key && $(cat "$7") == '{"buildId":"new"}' &&
     $outcome != missing-runner ]]
}
beta_compose() {
  case "$1" in
    ps) cat "$state_dir/container" ;;
    up)
      echo switch >> "$state_dir/events"
      printf '%064d\n' 1 > "$state_dir/container"
      echo "$candidate_image_id" > "$state_dir/image"
      [[ $outcome != start-failed ]]
      ;;
    *) return 99 ;;
  esac
}
sudo() {
  shift
  case "$1 $2" in
    'docker ps') : ;;
    'docker inspect')
      if [[ $4 == '{{.Image}}' ]]; then cat "$state_dir/image"; else echo relay:attempted; fi ;;
    'docker image') cat "$state_dir/image" ;;
    'docker exec')
      if [[ $4 == printenv ]]; then echo "$build_id"; else echo '2 true true'; fi ;;
    'mv -fT') mv "$4" "$5" ;; # BSD mv lacks -T.
    *) "$@" ;;
  esac
}
if [[ $recovering_beta == true ]]; then
  check_recovery
  verify_recovery_runner
fi
switch_existing_beta
[[ $outcome != health-failed ]] || die 'The public health check failed.'
confirm_existing_beta
'''


class RollForwardTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.repo = Path(temp.name) / "repo"
        self.state = Path(temp.name) / "state"
        self.repo.mkdir()
        self.state.mkdir()
        self.git("init", "--quiet")
        self.commit("README.md", "first")
        for name, value in {
            "provisioned.env": "DEV_RELAY_DEPLOYMENT_ID=old",
            "runner.env": "E2B_TEMPLATE_BUILD_ID=old\nE2B_TEMPLATE_REF=old\nE2B_WORKFLOW_MODEL_PROOF={}\nE2B_API_KEY=fake-team-key",
            "beta.env": "private", "postgres.env": "private", "relay.env": "private",
            "tunnel.token": "private", "db": "1".zfill(32), "container": "", "image": "sha256:original",
        }.items():
            (self.state / name).write_text(value + "\n")
        self.journal = self.state / ".relay-update"

    def git(self, *args):
        subprocess.run(["git", "-c", "user.name=Test", "-c", "user.email=test@example.com",
                        "-c", "commit.gpgsign=false", *args], cwd=self.repo, check=True, capture_output=True)

    def commit(self, file, value):
        path = self.repo / file
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(value)
        self.git("add", file)
        self.git("commit", "--quiet", "-m", "fixture")

    def attempt(self, outcome, recovery=True):
        env = {**os.environ, "BETA": str(BETA), "state_dir": str(self.state), "outcome": outcome,
               "recovering_beta": str(recovery).lower(), "deployment_id": os.urandom(16).hex(),
               "XDG_CACHE_HOME": str(self.state / "missing-cache")}
        return subprocess.run(["bash", "-eu", "-o", "pipefail", "-c", ROLLOUT], cwd=self.repo,
                              env=env, text=True, capture_output=True)

    def migrated_but_unhealthy(self):
        failed = self.attempt("start-failed", recovery=False)
        self.assertNotEqual(failed.returncode, 0)
        self.assertTrue((self.journal / "migration-complete").exists(), failed.stderr)
        self.assertEqual((self.state / "events").read_text(), "migration\nswitch\n")

    def test_failed_switch_then_failed_health_then_fixed_descendant(self):
        self.migrated_but_unhealthy()
        first_id = (self.state / "provisioned.env").read_text()
        retry = self.attempt("health-failed")
        self.assertNotEqual(retry.returncode, 0)
        self.assertIn("retained for retry", retry.stderr)
        self.assertNotEqual((self.state / "provisioned.env").read_text(), first_id)
        self.commit("infra/relay/src/jobs/fix.ts", "fixed")
        success = self.attempt("healthy")
        self.assertEqual(success.returncode, 0, success.stderr)
        self.assertFalse(self.journal.exists())
        self.assertEqual((self.state / "events").read_text(), "migration\nswitch\nswitch\nswitch\n")

    def test_keeps_the_journal_if_a_repair_changes_migrations_or_runner(self):
        self.migrated_but_unhealthy()
        for path in ["infra/relay/migrations/postgres/test.sql", "apps/server/index.ts"]:
            with self.subTest(path=path):
                self.commit(path, "incompatible")
                result = self.attempt("healthy")
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("same Compose, migrations and runner inputs", result.stderr)
                self.git("revert", "--no-edit", "HEAD")
        self.assertTrue(self.journal.exists())
        self.assertEqual((self.state / "events").read_text(), "migration\nswitch\n")

    def test_recreates_a_missing_relay_using_the_verified_runner(self):
        self.migrated_but_unhealthy()
        (self.state / "container").write_text("")
        unavailable = self.attempt("missing-runner")
        self.assertIn("could not be verified against E2B", unavailable.stderr)
        self.assertNotEqual(unavailable.returncode, 0)
        self.assertTrue(self.journal.exists())
        success = self.attempt("healthy")
        self.assertEqual(success.returncode, 0, success.stderr)
        self.assertFalse((self.state / "missing-cache").exists())
        self.assertFalse(self.journal.exists())
        self.assertEqual((self.state / "events").read_text(), "migration\nswitch\nswitch\n")

    def test_interruption_after_database_commit_before_receipt_needs_inspection(self):
        failed = self.attempt("interrupted-after-migration", recovery=False)
        self.assertEqual(failed.returncode, 88)
        self.assertEqual((self.state / "db").read_text().strip(), "2".zfill(32))
        retry = self.attempt("healthy")
        self.assertNotEqual(retry.returncode, 0)
        self.assertIn("No confirmed migration receipt", retry.stderr)
        self.assertTrue(self.journal.exists())
        self.assertEqual((self.state / "events").read_text(), "migration\n")

    def test_rejects_missing_receipt_and_drift_before_switch(self):
        self.migrated_but_unhealthy()
        for file in ["db", "runner.env", "provisioned.env", "image", "relay.env", "beta.env"]:
            with self.subTest(file=file):
                path = self.state / file
                original = path.read_bytes()
                path.write_bytes(b"changed")
                self.assertNotEqual(self.attempt("healthy").returncode, 0)
                path.write_bytes(original)
        (self.journal / "migration-complete").unlink()
        failure = self.attempt("healthy")
        self.assertIn("No confirmed migration receipt", failure.stderr)
        self.assertNotEqual(failure.returncode, 0)
        self.assertTrue(self.journal.exists())
        self.assertEqual((self.state / "events").read_text(), "migration\nswitch\n")


if __name__ == "__main__":
    unittest.main()
