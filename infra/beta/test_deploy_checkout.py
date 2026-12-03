import fcntl
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest


ENTRY = Path(__file__).resolve().parents[2] / "scripts/deploy-beta.sh"


@unittest.skipIf(os.geteuid() == 0, "the deployment command requires a non-root operator")
class CheckoutTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name)
        self.repo = self.home / "launchpad-beta"
        self.repo.mkdir()
        bin_dir = self.home / "bin"
        bin_dir.mkdir()
        self.lock = self.home / "deploy.lock"
        self.lock.touch()
        self.env = {
            "PATH": f"{bin_dir}:{os.environ['PATH']}", "HOME": str(self.home),
            "GIT_CONFIG_NOSYSTEM": "1", "TEST_LOCK": str(self.lock),
        }
        # Substitute only host-specific commands. The checkout and file lock are real.
        commands = {
            "uname": '#!/bin/sh\ncase "$1" in -s) echo Linux;; -m) echo x86_64;; esac\n',
            "hostname": "#!/bin/sh\necho wp-worker01\n",
            "sudo": '#!/bin/sh\ncase "$1" in -v) exit 0;; -n) echo "$TEST_LOCK";; *) exit 1;; esac\n',
        }
        if not shutil.which("flock"):
            commands["flock"] = (
                "#!/usr/bin/env python3\nimport fcntl, sys\n"
                "try: fcntl.flock(int(sys.argv[2]), fcntl.LOCK_EX | fcntl.LOCK_NB)\n"
                "except BlockingIOError: sys.exit(1)\n"
            )
        for name, contents in commands.items():
            path = bin_dir / name
            path.write_text(contents)
            path.chmod(0o755)
        self.git("init", "--quiet")
        self.git("config", "user.name", "Operator")
        self.git("config", "user.email", "test@example.invalid")
        self.worker = self.repo / "infra/beta/deploy-release.sh"
        self.worker.parent.mkdir(parents=True)
        self.first = self.release("original")
        self.second = self.release("selected")
        self.git("checkout", "--detach", self.first)

    def git(self, *args):
        return subprocess.check_output(["git", *args], cwd=self.repo, env=self.env,
                                       text=True, stderr=subprocess.PIPE).strip()

    def release(self, label):
        self.worker.write_text(
            # A separate open file description cannot take this lock until the worker has exited.
            """python3 -c 'import fcntl, os, sys
with open(os.environ["TEST_LOCK"]) as lock:
    try: fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError: sys.exit(0)
    sys.exit(1)'
""" + f'echo "ran {label} at $revision"\n'
        )
        self.git("add", "infra/beta/deploy-release.sh")
        self.git("commit", "--quiet", "-m", label)
        return self.git("rev-parse", "HEAD")

    def deploy(self, revision):
        return subprocess.run(["bash", str(ENTRY), "--update-existing", "--revision", revision],
                              cwd=self.repo, env=self.env, text=True, capture_output=True, timeout=10)

    def test_locked_checkout_stays_put_then_runs_selected_code_under_same_lock(self):
        with self.lock.open() as other_deployer:
            fcntl.flock(other_deployer, fcntl.LOCK_EX)
            refused = self.deploy(self.second)
            self.assertNotEqual(refused.returncode, 0)
            self.assertIn("deployment is in progress", refused.stderr)
            self.assertEqual(self.git("rev-parse", "HEAD"), self.first)
        applied = self.deploy(self.second)
        self.assertEqual(applied.returncode, 0, applied.stderr)
        self.assertIn(f"ran selected at {self.second}", applied.stdout)
        self.assertEqual(self.git("rev-parse", "HEAD"), self.second)

    def test_rejects_dirty_checkout_and_non_fast_forward(self):
        self.worker.write_text("local edit\n")
        self.assertIn("clean beta checkout", self.deploy(self.second).stderr)
        self.assertEqual(self.worker.read_text(), "local edit\n")
        self.git("restore", "infra/beta/deploy-release.sh")
        divergent = self.release("divergent")
        self.assertIn("fast-forward", self.deploy(self.second).stderr)
        self.assertEqual(self.git("rev-parse", "HEAD"), divergent)

    def test_first_update_can_run_the_entry_from_the_selected_git_object(self):
        self.git("checkout", "--detach", self.second)
        entry = self.repo / "scripts/deploy-beta.sh"
        entry.parent.mkdir()
        entry.write_bytes(ENTRY.read_bytes())
        self.git("add", "scripts/deploy-beta.sh")
        self.git("commit", "--quiet", "-m", "locked deploy entry")
        target = self.git("rev-parse", "HEAD")
        self.git("checkout", "--detach", self.first)
        self.assertFalse(entry.exists())
        selected_entry = self.git("show", f"{target}:scripts/deploy-beta.sh")
        run = subprocess.run(["bash", "-s", "--", "--update-existing", "--revision", target],
                             input=selected_entry, cwd=self.repo, env=self.env, text=True,
                             capture_output=True, timeout=10)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertIn(f"ran selected at {target}", run.stdout)
        self.assertEqual(self.git("rev-parse", "HEAD"), target)
