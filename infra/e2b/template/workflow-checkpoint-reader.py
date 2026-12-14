"""Read selected checkout files as the workflow user. Stdout is a private binary pipe."""

import json
import os
import re
import stat
import struct
import subprocess
import sys
import tempfile


MAX_MANIFEST = 32 * 1024 * 1024
MAX_EXCLUDE = 64 * 1024
MAX_PATH = 4096
MAX_PATH_LIST = 16 * 1024 * 1024
MAX_ROLLOUT = 64 * 1024 * 1024
MAX_CONVERSATION_FILES = 256
MAX_CONVERSATION_ENTRIES = 8192
CODEX_HOME = "/home/launchpad-workflow/.codex"
CLAUDE_HOME = "/home/launchpad-workflow/.claude"
CLAUDE_SIDECAR_NAME = re.compile(r"[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}")
CLAUDE_FILE_LIMIT = 64 * 1024 * 1024
CLAUDE_TOTAL_LIMIT = 256 * 1024 * 1024
CLAUDE_FILE_COUNT = 256
INSTALLED_READER = "/opt/launchpad/bin/launchpad-workflow-checkpoint-reader.py"
WORKFLOW_GIT = "/opt/launchpad/bin/launchpad-workflow-git"
NATIVE_ID = re.compile(rb"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\n?")
FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
DIRECTORY_FLAGS = FLAGS | os.O_DIRECTORY
COMPLETE, FILE, EXECUTABLE, SYMLINK, MISSING, DIRECTORY = range(6)


def paths_from_manifest(data):
    if len(data) > MAX_MANIFEST or (data and not data.endswith(b"\0")):
        raise ValueError("Invalid manifest")
    root = {}
    for path in data.split(b"\0")[:-1]:
        if len(path) > MAX_PATH:
            raise ValueError("Path too long")
        tree = root
        for name in path.split(b"/"):
            if not name or name in (b".", b"..") or name.lower() == b".git":
                raise ValueError("Invalid path")
            tree = tree.setdefault(name, {})
    return root


def entry_info(directory, name):
    try:
        return os.stat(name, dir_fd=directory, follow_symlinks=False)
    except FileNotFoundError:
        return None


def checked_open(directory, name, before, flags, owner):
    fd = os.open(name, flags, dir_fd=directory)
    actual = os.fstat(fd)
    if (actual.st_dev, actual.st_ino, actual.st_uid, stat.S_IFMT(actual.st_mode)) != (
        before.st_dev, before.st_ino, owner, stat.S_IFMT(before.st_mode)
    ):
        os.close(fd)
        raise ValueError("Checkout entry changed")
    return fd


def transfer_file(fd, info, out):
    remaining = info.st_size
    while remaining:
        chunk = os.read(fd, min(remaining, 64 * 1024))
        if not chunk:
            raise ValueError("Truncated checkout file")
        out.write(chunk)
        remaining -= len(chunk)
    after = os.fstat(fd)
    if (after.st_size, after.st_ctime_ns) != (info.st_size, info.st_ctime_ns):
        raise ValueError("Checkout file changed")


def frame(out, kind, path=b"", size=0):
    out.write(struct.pack(">BIQ", kind, len(path), size))
    out.write(path)


def stream_entries(directory, tree, owner, out, prefix=b""):
    for name, children in tree.items():
        path = prefix + name
        info = entry_info(directory, name)
        if info is None:
            frame(out, MISSING, path)
        elif info.st_uid != owner:
            raise ValueError("Invalid checkout entry owner")
        elif stat.S_ISLNK(info.st_mode):
            target = os.readlink(name, dir_fd=directory)
            frame(out, SYMLINK, path, len(target))
            out.write(target)
        elif stat.S_ISDIR(info.st_mode):
            if not children:
                frame(out, MISSING, path)
                continue
            fd = checked_open(directory, name, info, DIRECTORY_FLAGS, owner)
            try:
                frame(out, DIRECTORY, path)
                stream_entries(fd, children, owner, out, path + b"/")
            finally:
                os.close(fd)
        elif stat.S_ISREG(info.st_mode):
            fd = checked_open(directory, name, info, FLAGS, owner)
            try:
                actual = os.fstat(fd)
                frame(out, EXECUTABLE if actual.st_mode & stat.S_IXUSR else FILE, path, actual.st_size)
                transfer_file(fd, actual, out)
            finally:
                os.close(fd)
        else:
            raise ValueError("Unsupported checkout entry")


def stream_exclude(root, owner, out):
    opened = []
    try:
        directory = root
        for name, optional in [(b".git", False), (b"info", True), (b"exclude", True)]:
            info = entry_info(directory, name)
            if info is None and optional:
                return
            if info is None or info.st_uid != owner:
                raise ValueError("Invalid ignore rules path")
            if name == b"exclude":
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > MAX_EXCLUDE:
                    raise ValueError("Invalid ignore rules file")
                fd = checked_open(directory, name, info, FLAGS, owner)
                opened.append(fd)
                actual = os.fstat(fd)
                if (actual.st_size, actual.st_ctime_ns, actual.st_nlink) != (
                    info.st_size, info.st_ctime_ns, info.st_nlink
                ):
                    raise ValueError("Ignore rules changed")
                transfer_file(fd, actual, out)
                return
            if not stat.S_ISDIR(info.st_mode):
                raise ValueError("Invalid ignore rules directory")
            directory = checked_open(directory, name, info, DIRECTORY_FLAGS, owner)
            opened.append(directory)
    finally:
        for fd in reversed(opened):
            os.close(fd)


def read_git_field(pipe):
    field = bytearray()
    while len(field) <= MAX_EXCLUDE:
        byte = pipe.read(1)
        if byte == b"\0":
            return bytes(field)
        if not byte:
            break
        field.extend(byte)
    raise ValueError("Invalid baseline ignore response")


def stream_paths(root, owner, listing, out):
    if not os.path.isabs(listing) or os.path.normpath(listing) != listing or "\0" in listing:
        raise ValueError("Invalid baseline ignore directory")
    rules = os.path.join(listing, "rules")
    listing_info = os.stat(listing, follow_symlinks=False)
    rules_info = os.stat(rules, follow_symlinks=False)
    if (not stat.S_ISDIR(listing_info.st_mode) or not stat.S_ISDIR(rules_info.st_mode)
            or listing_info.st_uid != rules_info.st_uid
            or (listing_info.st_mode | rules_info.st_mode) & 0o022):
        raise ValueError("Invalid baseline ignore directory")

    # The listing repo contains committed ignore files and pinned local excludes.
    # The live checkout supplies paths only, so generated rules cannot hide edits.
    command = [
        WORKFLOW_GIT if __file__ == INSTALLED_READER else "/usr/bin/git",
        "--no-optional-locks", "--git-dir", listing, "--work-tree", rules,
        "-c", "safe.directory=" + listing, "-c", "safe.directory=" + rules,
        "-c", "core.bare=false", "-c", "core.ignorecase=false", "-c", "core.excludesFile=/dev/null",
        "check-ignore", "--no-index", "--verbose", "--non-matching", "-z", "--stdin",
    ]
    env = {"GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
           "GIT_FLUSH": "1", "LC_ALL": "C", "TMPDIR": "/tmp"}
    size = 0
    with tempfile.TemporaryFile() as errors, subprocess.Popen(
        command, cwd=rules, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=errors,
    ) as git:
        def ignored(path):
            # check-ignore treats a leading : as pathspec magic and rejects literal mode.
            query = b"./" + path
            git.stdin.write(query + b"\0")
            git.stdin.flush()
            source, line, pattern, returned_path = [read_git_field(git.stdout) for _ in range(4)]
            if returned_path != query or bool(source) != bool(line) or bool(line) != bool(pattern):
                raise ValueError("Invalid baseline ignore response")
            return bool(pattern) and not pattern.startswith(b"!")

        def walk(directory, prefix):
            nonlocal size
            with os.scandir(directory) as entries:
                for entry in entries:
                    name = os.fsencode(entry.name)
                    if name.lower() == b".git":
                        if not prefix and name == b".git":
                            continue
                        raise ValueError("Unsupported checkout metadata")
                    path = prefix + name
                    if len(path) > MAX_PATH:
                        raise ValueError("Path too long")
                    info = entry.stat(follow_symlinks=False)
                    directory_entry = stat.S_ISDIR(info.st_mode)
                    # Git's untracked listing skips special files such as sockets.
                    if not (directory_entry or stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode)):
                        continue
                    if ignored(path + b"/" if directory_entry else path):
                        continue
                    if info.st_uid != owner:
                        raise ValueError("Invalid checkout entry owner")
                    if directory_entry:
                        fd = checked_open(directory, name, info, DIRECTORY_FLAGS, owner)
                        try:
                            walk(fd, path + b"/")
                        finally:
                            os.close(fd)
                    else:
                        size += len(path) + 1
                        if size > MAX_PATH_LIST:
                            raise ValueError("Checkout path list is too large")
                        out.write(path + b"\0")

        try:
            walk(root, b"")
            git.stdin.close()
            if git.stdout.read(1) or git.wait() not in (0, 1) or errors.tell():
                raise ValueError("Baseline ignores could not be checked")
        finally:
            if git.poll() is None:
                git.kill()


def list_conversation_files(root, owner, native_id):
    paths = []
    rollout_count = rollout_size = file_count = file_size = entries = metadata_size = 0

    def walk(directory, prefix, depth, rollouts):
        nonlocal rollout_count, rollout_size, file_count, file_size, entries, metadata_size
        with os.scandir(directory) as listing:
            for entry in listing:
                entries += 1
                if entries > MAX_CONVERSATION_ENTRIES:
                    raise ValueError("Too many conversation storage entries")
                name = entry.name
                info = entry.stat(follow_symlinks=False)
                relative = prefix + "/" + name
                if len(os.fsencode(relative)) > MAX_PATH:
                    raise ValueError("Conversation path is too long")
                if stat.S_ISLNK(info.st_mode):
                    raise ValueError("Conversation path must not be a symlink")
                if stat.S_ISDIR(info.st_mode):
                    if rollouts and (depth >= 4 or not re.fullmatch(r"[0-9]{2,4}", name)):
                        continue
                    fd = checked_open(directory, name, info, DIRECTORY_FLAGS, owner)
                    try:
                        walk(fd, relative, depth + 1, rollouts)
                    finally:
                        os.close(fd)
                    continue
                if rollouts and not (name.startswith("rollout-") and name.endswith(".jsonl")):
                    continue
                if not stat.S_ISREG(info.st_mode) or info.st_uid != owner or info.st_nlink != 1:
                    raise ValueError("Invalid conversation file")
                if rollouts:
                    fd = checked_open(directory, name, info, FLAGS, owner)
                    with os.fdopen(fd, "rb") as file:
                        opened = os.fstat(file.fileno())
                        if opened.st_nlink != 1:
                            raise ValueError("Conversation file must not be a hard link")
                        line = file.readline(MAX_ROLLOUT + 1)
                        metadata_size += len(line)
                        if len(line) > MAX_ROLLOUT or metadata_size > 4 * MAX_ROLLOUT:
                            raise ValueError("Native metadata exceeds its export limit")
                        metadata = json.loads(line)
                        after = os.fstat(file.fileno())
                        if (opened.st_size, opened.st_ctime_ns, opened.st_nlink) != (
                            after.st_size, after.st_ctime_ns, after.st_nlink
                        ):
                            raise ValueError("Conversation file changed")
                    if not isinstance(metadata, dict) or not isinstance(metadata.get("payload"), dict):
                        raise ValueError("Invalid conversation metadata")
                    payload = metadata["payload"]
                    if (metadata.get("type") != "session_meta"
                            or payload.get("session_id", payload.get("id")) != native_id):
                        continue
                    rollout_count += 1
                    rollout_size += opened.st_size
                    if (opened.st_size > MAX_ROLLOUT or rollout_size > 4 * MAX_ROLLOUT
                            or rollout_count > MAX_CONVERSATION_FILES):
                        raise ValueError("Native history exceeds its export limit")
                else:
                    file_count += 1
                    file_size += info.st_size
                    if file_size > MAX_ROLLOUT or file_count > MAX_CONVERSATION_FILES:
                        raise ValueError("Native files exceed their export limit")
                paths.append(relative)

    for category in ("sessions", "archived_sessions", "native-files"):
        info = entry_info(root, category)
        if info is None:
            continue
        fd = checked_open(root, category, info, DIRECTORY_FLAGS, owner)
        try:
            walk(fd, category, 0, category != "native-files")
        finally:
            os.close(fd)
    return sorted(paths)


def list_claude_conversation_files(root, owner, session_id):
    info = entry_info(root, "projects")
    if info is None:
        return []
    projects = checked_open(root, "projects", info, DIRECTORY_FLAGS, owner)
    paths, sizes, entries = [], [], 0

    def add(directory, name, relative):
        info = entry_info(directory, name)
        if (info is None or not stat.S_ISREG(info.st_mode) or info.st_uid != owner or info.st_nlink != 1
                or info.st_size > CLAUDE_FILE_LIMIT):
            raise ValueError("Invalid conversation file")
        paths.append(relative)
        sizes.append(info.st_size)
        if len(paths) > CLAUDE_FILE_COUNT or sum(sizes) > CLAUDE_TOTAL_LIMIT:
            raise ValueError("Native history exceeds its export limit")

    def walk(directory, prefix, depth):
        nonlocal entries
        for name in sorted(os.listdir(directory)):
            entries += 1
            if entries > MAX_CONVERSATION_ENTRIES or not CLAUDE_SIDECAR_NAME.fullmatch(name):
                raise ValueError("Invalid conversation sidecar")
            info = entry_info(directory, name)
            if info is not None and stat.S_ISDIR(info.st_mode) and depth < 3:
                fd = checked_open(directory, name, info, DIRECTORY_FLAGS, owner)
                try:
                    walk(fd, prefix + "/" + name, depth + 1)
                finally:
                    os.close(fd)
            else:
                add(directory, name, prefix + "/" + name)

    try:
        matches = []
        for project in sorted(os.listdir(projects)):
            entries += 1
            if entries > MAX_CONVERSATION_ENTRIES:
                raise ValueError("Too many conversation storage entries")
            project_info = entry_info(projects, project)
            if project_info is None or not stat.S_ISDIR(project_info.st_mode):
                continue
            fd = checked_open(projects, project, project_info, DIRECTORY_FLAGS, owner)
            if entry_info(fd, session_id + ".jsonl") is None:
                os.close(fd)
            else:
                matches.append((project, fd))
        try:
            if len(matches) > 1:
                raise ValueError("More than one copy of the native conversation exists")
            for project, fd in matches:
                prefix = "projects/" + project
                add(fd, session_id + ".jsonl", prefix + "/" + session_id + ".jsonl")
                sidecar = entry_info(fd, session_id)
                if sidecar is not None:
                    sidecar_fd = checked_open(fd, session_id, sidecar, DIRECTORY_FLAGS, owner)
                    try:
                        walk(sidecar_fd, prefix + "/" + session_id, 0)
                    finally:
                        os.close(sidecar_fd)
        finally:
            for _, fd in matches:
                os.close(fd)
    finally:
        os.close(projects)
    if len(os.fsencode("\0".join(paths))) > MAX_PATH_LIST:
        raise ValueError("Conversation paths exceed their limit")
    return paths


def main(mode, source, out):
    root = os.open(b".", DIRECTORY_FLAGS)
    try:
        owner = os.getuid()
        if os.fstat(root).st_uid != owner:
            raise ValueError("Invalid checkout owner")
        if mode == "capture":
            tree = paths_from_manifest(source.read(MAX_MANIFEST + 1))
            stream_entries(root, tree, owner, out)
            frame(out, COMPLETE)
        elif mode == "exclude":
            stream_exclude(root, owner, out)
        elif mode == "paths":
            path = source.read(MAX_PATH + 1)
            if len(path) > MAX_PATH:
                raise ValueError("Baseline ignore directory path is too long")
            stream_paths(root, owner, path.decode("utf-8"), out)
        elif mode == "conversation-files":
            native_id = source.read(38)
            if os.getcwd() not in (CODEX_HOME, CLAUDE_HOME) or not NATIVE_ID.fullmatch(native_id):
                raise ValueError("Invalid native conversation lookup")
            listing = list_conversation_files if os.getcwd() == CODEX_HOME else list_claude_conversation_files
            paths = listing(root, owner, native_id.rstrip(b"\n").decode("ascii"))
            out.write(json.dumps(paths, ensure_ascii=False).encode("utf-8"))
        else:
            raise ValueError("Unknown checkpoint read")
        out.flush()
    finally:
        os.close(root)


if __name__ == "__main__":
    try:
        main(sys.argv[1], sys.stdin.buffer, sys.stdout.buffer)
    except (IndexError, OSError, RecursionError, ValueError):
        sys.exit(74)
