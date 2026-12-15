import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest import mock


spec = importlib.util.spec_from_file_location(
    "checkpoint_reader", Path(__file__).with_name("workflow-checkpoint-reader.py")
)
reader = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reader)
NATIVE_ID = "2e9a9608-3f3f-46a2-89e1-43dd8aea348c"


class CheckpointPathTest(unittest.TestCase):
    def test_uses_baseline_rules_and_prunes_ignored_directories(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            listing = base / "listing"
            subprocess.run(["/usr/bin/git", "init", "--quiet", "--bare", "--template=", str(listing)], check=True)
            rules = listing / "rules"
            (rules / "src").mkdir(parents=True)
            (rules / ".gitignore").write_text("/dependencies/\n\\!generated\n")
            (rules / "src" / ".gitignore").write_text("*.txt\n!keep.txt\n")
            (listing / "info").mkdir(exist_ok=True)
            (listing / "info" / "exclude").write_text("/local.log\n")
            project = base / "project"
            for path in (".git", "src", "dependencies/.git"):
                (project / path).mkdir(parents=True)
            (project / ".gitignore").write_text("*\n")
            (project / "src" / ".gitignore").write_text("*\n")
            for path in ("src/keep.txt", "src/ignored.txt", "src/new.ts", "!generated", ":(glob)literal", "local.log"):
                (project / path).write_text("fixture")
            os.mkfifo(project / "src" / "runtime-pipe")
            (project / "src" / "link").symlink_to(project / "dependencies")
            output = io.BytesIO()
            fd = os.open(project, reader.DIRECTORY_FLAGS)
            try:
                reader.stream_paths(fd, os.getuid(), str(listing), output)
            finally:
                os.close(fd)
            paths = output.getvalue().split(b"\0")
            self.assertEqual(paths.pop(), b"")
            self.assertCountEqual(paths, [b".gitignore", b":(glob)literal", b"src/.gitignore", b"src/keep.txt", b"src/new.ts", b"src/link"])


class ConversationFileTest(unittest.TestCase):
    def test_lists_only_owned_native_history_and_refuses_links_or_other_directories(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            active = home / "sessions" / "2026" / "11" / "24"
            archived = home / "archived_sessions"
            native_files = home / "native-files"
            for folder in (active, archived, native_files):
                folder.mkdir(parents=True)
            current = active / "rollout-current.jsonl"
            past = archived / "rollout-past.jsonl"
            for file in (current, past):
                file.write_text(json.dumps({"type": "session_meta", "payload": {"id": NATIVE_ID}}))
            (active / "rollout-other.jsonl").write_text(json.dumps({
                "type": "session_meta", "payload": {"session_id": "unrelated"},
            }))
            (native_files / "proof.txt").write_text("test file")
            (home / "auth.json").write_text("fixture")
            fd = os.open(home, reader.DIRECTORY_FLAGS)
            try:
                self.assertEqual(reader.list_conversation_files(fd, os.getuid(), NATIVE_ID), [
                    "archived_sessions/rollout-past.jsonl",
                    "native-files/proof.txt",
                    "sessions/2026/11/24/rollout-current.jsonl",
                ])
                (native_files / "link").symlink_to(home / "auth.json")
                with self.assertRaisesRegex(ValueError, "symlink"):
                    reader.list_conversation_files(fd, os.getuid(), NATIVE_ID)
            finally:
                os.close(fd)
        with mock.patch.object(reader, "CODEX_HOME", "/different/home"):
            with self.assertRaisesRegex(ValueError, "Invalid native conversation lookup"):
                reader.main("conversation-files", io.BytesIO(NATIVE_ID.encode()), io.BytesIO())

    def test_lists_one_claude_session_with_its_sidecar_and_nothing_else(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            project = home / "projects" / "-workspace-project"
            (project / NATIVE_ID / "subagents").mkdir(parents=True)
            (project / NATIVE_ID / "tool-results").mkdir()
            (project / f"{NATIVE_ID}.jsonl").write_text("{}\n")
            (project / NATIVE_ID / "subagents" / "agent-1.jsonl").write_text("{}\n")
            (project / NATIVE_ID / "tool-results" / "result.txt").write_text("output")
            (project / "other-session.jsonl").write_text("{}\n")
            (home / "settings.json").write_text("{}")
            (home / ".credentials.json").write_text("fixture")
            fd = os.open(home, reader.DIRECTORY_FLAGS)
            try:
                def listing():
                    return reader.list_claude_conversation_files(fd, os.getuid(), NATIVE_ID)

                self.assertEqual(listing(), [
                    f"projects/-workspace-project/{NATIVE_ID}.jsonl",
                    f"projects/-workspace-project/{NATIVE_ID}/subagents/agent-1.jsonl",
                    f"projects/-workspace-project/{NATIVE_ID}/tool-results/result.txt",
                ])
                (project / NATIVE_ID / "tool-results" / "link").symlink_to(home / ".credentials.json")
                with self.assertRaisesRegex(ValueError, "Invalid conversation file"):
                    listing()
                (project / NATIVE_ID / "tool-results" / "link").unlink()
                copy = home / "projects" / "-workspace-copy"
                copy.mkdir()
                (copy / f"{NATIVE_ID}.jsonl").write_text("{}\n")
                with self.assertRaisesRegex(ValueError, "More than one copy"):
                    listing()
            finally:
                os.close(fd)
            empty = os.open(home / "projects", reader.DIRECTORY_FLAGS)
            try:
                self.assertEqual(reader.list_claude_conversation_files(empty, os.getuid(), NATIVE_ID), [])
            finally:
                os.close(empty)


if __name__ == "__main__":
    unittest.main()
