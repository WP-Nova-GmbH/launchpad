#!/usr/bin/python3 -IS
"""Guest workload tracking, not a security boundary against guest root.

The VM remains the isolation boundary. Delegated cgroups retain ordinary detached
children after their parent exits. The server stays outside these groups so it can
export a stopped workspace. Every launch and seal shares one kernel lock.
"""
import contextlib
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

ROOT = Path("/sys/fs/cgroup/user/launchpad-workloads")
STATE = Path("/run/launchpad-workloads")
BOOT = Path("/proc/sys/kernel/random/boot_id")
IDENTIFIER = re.compile(r"[a-f0-9]{32}\Z")
KINDS = {"process", "provider", "terminal"}
COORDINATOR_UID = 1000
WORKFLOW_MARKER = Path('/etc/launchpad/workflow-guest')
WORKFLOW_EXEC = '/opt/launchpad/bin/launchpad-workload-exec'
WORKFLOW_UID = 10001
DUMP_POLICY = Path('/proc/sys/fs/suid_dumpable')
WORKFLOW_NATIVE_MODE = 0o751
CHECKPOINT_PYTHON = Path('/opt/launchpad/bin/launchpad-workflow-reader-python')
CHECKPOINT_READER = Path('/opt/launchpad/bin/launchpad-workflow-checkpoint-reader.py')
WORKFLOW_CODEX_HOME = '/home/launchpad-workflow/.codex'
WORKFLOW_CLAUDE_HOME = '/home/launchpad-workflow/.claude'
NATIVES = {
    'codex': ('/opt/launchpad/codex-native.json', '0.159.3'),
    'claude': ('/opt/launchpad/claude-native.json', '2.1.337'),
}
CODEX_COMMANDS = {'codex', '/usr/bin/codex', '/opt/launchpad/node/bin/codex'}
CLAUDE_COMMANDS = {'claude', '/usr/bin/claude', '/opt/launchpad/node/bin/claude'}
WORKFLOW_GIT = Path('/opt/launchpad/bin/launchpad-workflow-git')
RESOURCE_MONITOR = Path('/opt/launchpad/server/resource-monitor/t3-resource-monitor')
WORKFLOW_SETUP_OWNER = Path('/opt/launchpad/bin/launchpad-workflow-setup-owner')
TRUSTED_PATH = '/opt/launchpad/bin:/opt/launchpad/node/bin:/usr/sbin:/usr/bin:/sbin:/bin'
SHARED_TOOLS = Path('/usr/local')


def identifier(value):
    if not IDENTIFIER.fullmatch(value):
        raise ValueError("Invalid workload identifier")
    return value


def read_json(path):
    return json.loads(path.read_text())


def write_json(path, value):
    # Callers hold the lock; replace prevents an interrupted write from being
    # mistaken for an empty/open gate. /run is specific to this kernel boot.
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(value))
    if os.geteuid() == 0:
        owner = STATE.stat()
        os.chown(temporary, owner.st_uid, owner.st_gid)
    temporary.replace(path)


def initialize():
    if os.getuid() != 0 or not Path("/sys/fs/cgroup/cgroup.controllers").exists():
        raise RuntimeError("Workload tracking requires guest root and cgroup v2")
    import pwd
    owner = pwd.getpwnam("user")
    parent = ROOT.parent
    parent.mkdir(exist_ok=True)
    ROOT.mkdir(exist_ok=True)
    STATE.mkdir(mode=0o700, exist_ok=True)
    COORDINATORS.mkdir(mode=0o755, exist_ok=True)
    COORDINATOR_STATE.mkdir(mode=0o755, exist_ok=True)
    immutable(COORDINATORS, True)
    immutable(COORDINATOR_STATE, True)
    # cgroup v2 requires write access at the common ancestor when moving the
    # launcher from envd's /user group into its newly created child group.
    for path in [ROOT, ROOT / "cgroup.procs", parent / "cgroup.procs", STATE]:
        os.chown(path, owner.pw_uid, owner.pw_gid)
    lock = STATE / "lock"
    lock.touch(exist_ok=True)
    os.chown(lock, owner.pw_uid, owner.pw_gid)
    with lock.open("r+") as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        gate = STATE / "gate.json"
        boot_id = BOOT.read_text().strip()
        if gate.exists():
            if read_json(gate)["bootId"] != boot_id:
                raise RuntimeError("Unexpected workload state from another boot")
            return
        # No user processes autostart in the template. The server's durable
        # ownership fence still controls setup and every execution admission.
        write_json(gate, {"bootId": boot_id, "sealedBy": None, "epoch": 0})
        os.chown(gate, owner.pw_uid, owner.pw_gid)


@contextlib.contextmanager
def locked(*, blocking=True):
    with (STATE / "lock").open("r+") as handle:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX if blocking else fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            if blocking:
                raise
            yield None
            return
        gate = read_json(STATE / "gate.json")
        if gate["bootId"] != BOOT.read_text().strip():
            raise RuntimeError("Workload boot identity changed")
        yield gate


def populated(group):
    values = dict(line.split() for line in (group / "cgroup.events").read_text().splitlines())
    if values.get("populated") not in {"0", "1"}:
        raise RuntimeError("Workload occupancy is unknown")
    return values["populated"] == "1"


def inventory(gate):
    groups = []
    for group in sorted(ROOT.iterdir()):
        if not group.is_dir():
            continue
        identifier(group.name)
        record_path = STATE / (group.name + ".json")
        if populated(group):
            record = read_json(record_path)
            if record["bootId"] != gate["bootId"] or record["id"] != group.name:
                raise RuntimeError("Unrecognized workload group")
            groups.append(record)
        else:
            # An interrupted launcher may have created its empty group before
            # writing metadata. Under this lock no managed launch can enter it.
            group.rmdir()
            record_path.unlink(missing_ok=True)
    return {"bootId": gate["bootId"], "epoch": gate["epoch"], "sealedBy": gate["sealedBy"],
            "groups": groups, "stopped": not groups}


def process_identity(pid):
    raw = Path(f'/proc/{pid}/stat').read_text()
    fields = raw[raw.rindex(') ') + 2:].split()
    return {'startTicks': fields[19], 'processGroup': int(fields[2]), 'state': fields[0]}


def pinned_native(provider='codex'):
    path, version = NATIVES[provider]
    manifest = Path(path)
    immutable(manifest)
    native = read_json(manifest)
    executable = Path(native['executable'])
    info = immutable(executable)
    if native['version'] != version or not info.st_mode & 0o111:
        raise RuntimeError('Native executable identity changed')
    return native, executable, info


def workflow_native(provider='codex'):
    native, executable, info = pinned_native(provider)
    require_workflow_executable(info)
    return native, executable, info


def record_provider(record):
    provider = record.get('provider', 'codex')
    if provider not in NATIVES:
        raise RuntimeError('Unknown workflow provider')
    return provider


def launch_provider(executable_name):
    for provider, names in (('codex', CODEX_COMMANDS), ('claude', CLAUDE_COMMANDS)):
        if executable_name in names or executable_name == str(workflow_native(provider)[1]):
            return provider
    raise RuntimeError('Workflow providers require a packaged native Codex or Claude')


def require_workflow_executable(info):
    import stat
    if info.st_gid != COORDINATOR_UID or stat.S_IMODE(info.st_mode) != WORKFLOW_NATIVE_MODE:
        raise RuntimeError('Workflow executable is not execute-only for workloads')


def native_executable_fingerprint(info):
    return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def verify_native_executable(provider='codex'):
    import hashlib
    native, executable, info = pinned_native(provider)
    fingerprint = native_executable_fingerprint(info)
    digest = hashlib.sha256()
    with os.fdopen(os.open(executable, os.O_RDONLY | os.O_NOFOLLOW), 'rb') as source:
        if native_executable_fingerprint(os.fstat(source.fileno())) != fingerprint:
            raise RuntimeError('Native executable identity changed')
        for chunk in iter(lambda: source.read(1024 * 1024), b''):
            digest.update(chunk)
        if native_executable_fingerprint(os.fstat(source.fileno())) != fingerprint:
            raise RuntimeError('Native executable identity changed')
    if digest.hexdigest() != native['sha256']:
        raise RuntimeError('Native executable identity changed')
    return (native['sha256'], executable, fingerprint)


def native_process_identity(gate, work_id, pid, pinned):
    native, _, info = pinned
    if not os.path.samestat(info, Path(f'/proc/{pid}/exe').stat()):
        raise RuntimeError('Native executable identity changed')
    record = read_json(STATE / (work_id + '.json'))
    stat = process_identity(pid)
    if (record['id'] != work_id or record['kind'] != 'provider' or record['leaderPid'] != pid
            or record['bootId'] != gate['bootId'] or record['startTicks'] != stat['startTicks']
            or (workflow_guest() and record.get('workflow') is not True)
            or stat['processGroup'] != pid):
        raise RuntimeError('Native leader identity changed')
    return {'bootId': gate['bootId'], 'groupId': work_id, 'pid': pid,
            'startTicks': stat['startTicks'], 'executableSha256': native['sha256']}


def native_identity(gate, work_id, pid, verified, provider='codex'):
    pinned = pinned_native(provider)
    native, executable, info = pinned
    if (native['sha256'], executable, native_executable_fingerprint(info)) != verified:
        raise RuntimeError('Native executable identity changed')
    return native_process_identity(gate, work_id, pid, pinned)


def wait_cgroup_event(group, key, value, seconds=2):
    import select
    with (group / 'cgroup.events').open() as events:
        poll = select.poll()
        poll.register(events, select.POLLPRI | select.POLLERR)
        deadline = time.monotonic() + seconds
        while True:
            events.seek(0)
            if dict(line.split() for line in events.read().splitlines()).get(key) == value:
                return
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise RuntimeError('Kernel workload receipt is unavailable')
            poll.poll(max(1, int(remaining * 1000)))


def stop_workloads(gate, seconds=5):
    # cgroup.kill initiates termination; it is not a receipt that descendants
    # have exited. Keep admission sealed while waiting for kernel notifications.
    expected = (gate['bootId'], gate['epoch'], gate['sealedBy'])
    groups = [ROOT / record['id'] for record in inventory(gate)['groups']]
    deadline = time.monotonic() + seconds
    for group in groups:
        (group / 'cgroup.kill').write_text('1')
    for group in groups:
        wait_cgroup_event(group, 'populated', '0', seconds=max(0, deadline - time.monotonic()))
    if ((gate['bootId'], gate['epoch'], gate['sealedBy']) != expected
            or BOOT.read_text().strip() != expected[0]):
        raise RuntimeError('Workload shutdown ownership changed')
    receipt = inventory(gate)
    if not receipt['stopped']:
        raise RuntimeError('Kernel workload shutdown is still pending')
    return receipt


def exclusive_provider(group, identity):
    # A subtree, including an empty unexpected one, is not a single owned harness.
    if any(p.is_dir() for p in group.iterdir()):
        return False
    if set(map(int, (group / 'cgroup.procs').read_text().split())) != {identity['pid']}:
        return False
    members = set()
    for entry in Path('/proc').iterdir():
        if not entry.name.isdecimal():
            continue
        try:
            if process_identity(int(entry.name))['processGroup'] == identity['pid']:
                members.add(int(entry.name))
        except FileNotFoundError:
            continue
    return members == {identity['pid']}


def idle_provider_stop_record(expected, operation, *, signal_reserved=True):
    return {'identity': expected, 'operation': operation, 'signalReserved': signal_reserved}


def read_idle_provider_stop(gate, path):
    if 'idleProviderStop' in gate:
        return gate['idleProviderStop']
    return read_json(path) if path.exists() else None


def confirm_idle_provider_thaw(expected, *, owns_freeze=False):
    work_id = identifier(expected['groupId'])
    group = ROOT / work_id
    if not group.exists():
        return
    freezer = group / 'cgroup.freeze'
    setting = freezer.read_text().strip()
    if setting == '1' and owns_freeze:
        record = read_json(STATE / (work_id + '.json'))
        if (record['id'] != work_id or record['bootId'] != expected['bootId']
                or record['kind'] != 'provider' or record.get('workflow') is not True
                or record['leaderPid'] != expected['pid']
                or record['startTicks'] != expected['startTicks']):
            raise RuntimeError('Provider cgroup identity changed before thaw')
        freezer.write_text('0')
    elif setting != '0':
        raise RuntimeError('Provider cgroup is already frozen')
    wait_cgroup_event(group, 'frozen', '0')


def idle_provider_refusal(expected, operation, epoch):
    return {**idle_provider_stop_record(expected, operation, signal_reserved=False), 'epoch': epoch}


def inspect_idle_provider_stop(gate, expected, operation, *, gate_only=False):
    if gate['bootId'] != expected['bootId']:
        raise RuntimeError('Provider stop belongs to another boot')
    attempted = STATE / ('provider-stop-' + identifier(expected['groupId']) + '.json')
    recorded = gate.get('idleProviderStop') if gate_only else read_idle_provider_stop(gate, attempted)
    if recorded is not None:
        if (gate['sealedBy'] != operation
                or recorded != idle_provider_stop_record(expected, operation)):
            raise RuntimeError('Provider stop belongs to another operation')
        if 'idleProviderStop' in gate:
            # A helper can exit after reserving or sending SIGTERM and before
            # thawing. Releasing its exact freeze never authorizes a new signal.
            confirm_idle_provider_thaw(expected, owns_freeze=True)
        return {'status': 'reserved'}
    sealed = gate['sealedBy'] is not None
    open_epoch = gate['epoch'] - int(sealed)
    refusal = idle_provider_refusal(expected, operation, open_epoch)
    preparation = gate.get('idleProviderPreparation')
    if preparation is not None and (sealed or preparation != refusal):
        raise RuntimeError('Provider freeze belongs to another operation')
    if sealed and (gate['sealedBy'] != operation or gate.get('idleProviderRefusal') != refusal):
        raise RuntimeError('A sealed provider stop has no confirmed receipt')
    recovering = preparation is not None or sealed
    confirm_idle_provider_thaw(expected, owns_freeze=recovering)
    if recovering:
        # A retry can finish the rollback once the kernel confirms thaw.
        gate.pop('idleProviderPreparation', None)
        gate.update(epoch=open_epoch, sealedBy=None, idleProviderRefusal=refusal)
        write_json(STATE / 'gate.json', gate)
    if gate.get('idleProviderRefusal') == refusal:
        return {'status': 'rejected'}
    return {'status': 'refused'}


def recover_idle_provider_stop(gate, operation, boot_id, epoch):
    if gate['bootId'] != boot_id or gate['epoch'] != epoch:
        raise RuntimeError('Provider stop recovery gate changed')
    matches = [(field, gate[field]) for field in ('idleProviderPreparation', 'idleProviderStop')
               if field in gate and gate[field]['operation'] == operation]
    sealed_by = gate['sealedBy']
    refusal = gate.get('idleProviderRefusal')
    if (refusal is not None and refusal['operation'] == operation and sealed_by in (None, operation)
            and refusal['epoch'] == epoch - int(sealed_by is not None)):
        matches.append(('idleProviderRefusal', refusal))
    if not matches:
        return {'status': 'absent'}
    if len(matches) != 1:
        raise RuntimeError('Provider stop recovery evidence is inconsistent')
    field, record = matches[0]
    if record.get('signalReserved') is not (field == 'idleProviderStop'):
        raise RuntimeError('Provider stop recovery evidence is inconsistent')
    expected = record['identity']
    if (set(expected) != {'bootId', 'groupId', 'pid', 'startTicks', 'executableSha256'}
            or expected['bootId'] != boot_id or type(expected['pid']) is not int or expected['pid'] <= 1
            or not re.fullmatch(r'[0-9]{1,20}', expected['startTicks'])
            or not re.fullmatch(r'[a-f0-9]{64}', expected['executableSha256'])):
        raise RuntimeError('Provider stop recovery identity is invalid')
    return inspect_idle_provider_stop(gate, expected, operation, gate_only=True)


def confirm_idle_provider_stop(pidfd, nonce):
    import select
    if native_peer_control('write-idle-provider-marker', pidfd, nonce) != 0:
        raise RuntimeError('Provider output ordering is unavailable')
    print(json.dumps({'status': 'prepared'}), flush=True)
    # The cgroup stays frozen only for this bounded pipe exchange. A lost
    # coordinator, incomplete write or extra bytes never authorize SIGTERM.
    fd = sys.stdin.fileno()
    deadline = time.monotonic() + 5
    expected = b'stop\n'
    decision = b''
    while expected.startswith(decision):
        remaining = deadline - time.monotonic()
        if remaining <= 0 or not select.select([fd], [], [], remaining)[0]:
            return False
        chunk = os.read(fd, len(expected) + 1 - len(decision))
        if not chunk:
            return decision == expected
        decision += chunk
    return False


def stop_idle_provider(gate, expected, operation, *, marker_nonce=None):
    import errno
    import signal
    work_id = identifier(expected['groupId'])
    if gate['bootId'] != expected['bootId'] or gate['sealedBy'] not in {None, operation}:
        return {'admitted': False}
    attempted = STATE / ('provider-stop-' + work_id + '.json')
    recorded = read_idle_provider_stop(gate, attempted)
    if recorded is not None:
        if recorded != idle_provider_stop_record(expected, operation):
            raise RuntimeError('Another operation owns this stop')
        # This records only a reserved attempt, including an uncertain syscall.
        # The runtime must still observe its own child exit and flushed output;
        # a retry is never permission to signal again or claim physical exit.
        return {'admitted': True}
    current = inventory(gate)
    if len(current['groups']) != 1 or current['groups'][0]['id'] != work_id:
        return {'admitted': False}
    # Reject a stale leader before reading the entire binary with admission locked.
    provider = record_provider(read_json(STATE / (work_id + '.json')))
    if native_process_identity(gate, work_id, expected['pid'], pinned_native(provider)) != expected:
        return {'admitted': False}
    verified = verify_native_executable(provider)
    group = ROOT / work_id
    freezer = group / 'cgroup.freeze'
    if marker_nonce is not None and freezer.read_text().strip() != '0':
        raise RuntimeError('Provider cgroup is already frozen')
    pidfd = os.pidfd_open(expected['pid'])
    frozen = False
    try:
        if marker_nonce is not None:
            # The process holding the lock may disappear without running finally.
            # Only a matching operation can recover this freeze without signaling.
            gate['idleProviderPreparation'] = idle_provider_refusal(expected, operation, gate['epoch'])
            write_json(STATE / 'gate.json', gate)
        frozen = True
        freezer.write_text('1')
        wait_cgroup_event(group, 'frozen', '1')
        if (native_identity(gate, work_id, expected['pid'], verified) != expected
                or not exclusive_provider(group, expected)):
            return {'admitted': False}
        if marker_nonce is not None and not confirm_idle_provider_stop(pidfd, marker_nonce):
            return {'admitted': False}
        # Admission and any managed launch share this lock. No other group was
        # live, and the freezer prevents a child racing the ownership check.
        if marker_nonce is not None:
            # Seal and exact receipt must become durable together before the
            # syscall. A missing reply can then be recovered without signalling.
            gate['epoch'] += 1
            gate['sealedBy'] = operation
            del gate['idleProviderPreparation']
            gate['idleProviderStop'] = idle_provider_stop_record(expected, operation)
            write_json(STATE / 'gate.json', gate)
        elif gate['sealedBy'] is None:
            gate['epoch'] += 1
            gate['sealedBy'] = operation
            write_json(STATE / 'gate.json', gate)
        # Reserve before the syscall. If its result is uncertain, preserve the
        # attempt and gate; a retry never becomes permission to signal again.
        if marker_nonce is None:
            write_json(attempted, idle_provider_stop_record(expected, operation))
        try:
            signal.pidfd_send_signal(pidfd, signal.SIGTERM)
        except OSError as error:
            if marker_nonce is None or error.errno not in {errno.EPERM, errno.EACCES}:
                raise
            del gate['idleProviderStop']
            gate['idleProviderRefusal'] = idle_provider_refusal(expected, operation, gate['epoch'] - 1)
            write_json(STATE / 'gate.json', gate)
        else:
            return {'admitted': True}
    finally:
        try:
            if frozen:
                freezer.write_text('0')
        finally:
            os.close(pidfd)
    return {'admitted': False}


def signal_workflow(gate, work_id, pid, signal_name):
    import signal
    signals = {'HUP': signal.SIGHUP, 'INT': signal.SIGINT, 'TERM': signal.SIGTERM, 'KILL': signal.SIGKILL}
    if signal_name not in signals or pid <= 1:
        raise ValueError('Invalid workflow signal')
    group = ROOT / identifier(work_id)
    if not group.exists():
        return False
    record = read_json(STATE / (work_id + '.json'))
    if (record['id'] != work_id or record['bootId'] != gate['bootId'] or record['leaderPid'] != pid
            or record.get('workflow') is not True):
        raise RuntimeError('Workflow workload identity changed')
    if not populated(group):
        return False
    if signal_name == 'KILL':
        (group / 'cgroup.kill').write_text('1')
        return True
    try:
        pidfd = os.pidfd_open(pid)
    except ProcessLookupError:
        return False
    try:
        if (process_identity(pid)['startTicks'] != record['startTicks']
                or str(pid) not in (group / 'cgroup.procs').read_text().split()):
            return False
        signal.pidfd_send_signal(pidfd, signals[signal_name])
        return True
    except (FileNotFoundError, ProcessLookupError):
        return False
    finally:
        os.close(pidfd)


def stop_workflow_probe(gate, work_id, pid):
    group = ROOT / identifier(work_id)
    if pid <= 1:
        raise ValueError('Invalid workflow probe leader')
    if not group.exists():
        return False
    record = read_json(STATE / (work_id + '.json'))
    if (record['id'] != work_id or record['bootId'] != gate['bootId'] or record['leaderPid'] != pid
            or record.get('workflow') is not True or record['kind'] != 'probe'):
        raise RuntimeError('Workflow probe identity changed')
    if populated(group):
        (group / 'cgroup.kill').write_text('1')
        wait_cgroup_event(group, 'populated', '0')
    return True


def require_workflow_dump_policy(configure=False):
    if configure and DUMP_POLICY.read_text().strip() != '0':
        DUMP_POLICY.write_text('0\n')
    if DUMP_POLICY.read_text().strip() != '0':
        raise RuntimeError('Workflow process memory protection is unavailable')


def native_peer_control(action, pidfd, *args):
    return subprocess.run(
        [WORKFLOW_EXEC, action, str(pidfd), *map(str, args)],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        env={'LC_ALL': 'C'}, pass_fds=(pidfd,), timeout=3,
    ).returncode


def require_workflow_peer_support():
    require_workflow_dump_policy(configure=True)
    # Verify the actual cross-UID syscall and guest kernel policy before using
    # this template. A self-pidfd probe would bypass ptrace permission checks.
    with subprocess.Popen(
        ['/usr/bin/cat'], stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        user=WORKFLOW_UID, group=WORKFLOW_UID, extra_groups=[], env={'LC_ALL': 'C'}, cwd='/',
    ) as child:
        pidfd = os.pidfd_open(child.pid)
        try:
            if native_peer_control('probe-workflow-provider-pidfd', pidfd) != 0:
                raise RuntimeError('Workflow socket attribution is unavailable')
        finally:
            os.close(pidfd)


def verify_workflow_provider_peer(gate, work_id, pid, start_ticks, listener_port, client_port):
    require_workflow_dump_policy()
    if (pid <= 1 or not start_ticks.isdecimal() or len(start_ticks) > 20
            or not 1 <= listener_port <= 65535 or not 1 <= client_port <= 65535
            or listener_port == client_port):
        raise ValueError('Invalid workflow provider peer')
    group = ROOT / identifier(work_id)
    try:
        record = read_json(STATE / (work_id + '.json'))
        if (record['id'] != work_id or record['bootId'] != gate['bootId'] or record['kind'] != 'provider'
                or record['leaderPid'] != pid or record['startTicks'] != start_ticks
                or record.get('workflow') is not True):
            return False
        _, _, expected_executable = workflow_native(record_provider(record))
        pidfd = os.pidfd_open(pid)
        try:
            def still_provider():
                identity = process_identity(pid)
                proc = Path(f'/proc/{pid}')
                owner = proc.stat()
                environment = (proc / 'environ').stat()
                return (identity['startTicks'] == start_ticks and identity['processGroup'] == pid
                        and str(pid) in (group / 'cgroup.procs').read_text().split()
                        and (owner.st_uid, owner.st_gid) == (WORKFLOW_UID, WORKFLOW_UID)
                        and environment.st_uid == 0 and environment.st_mode & 0o077 == 0
                        and os.path.samestat(expected_executable, (proc / 'exe').stat()))

            if not still_provider():
                return False
            result = native_peer_control('inspect-workflow-provider-socket', pidfd, pid, listener_port, client_port)
            if result not in {0, 1}:
                raise RuntimeError('Workflow socket attribution is unavailable')
            require_workflow_dump_policy()
            return result == 0 and still_provider()
        finally:
            os.close(pidfd)
    except (FileNotFoundError, ProcessLookupError):
        return False


def native_setup_control(*args):
    immutable(RESOURCE_MONITOR)
    response = subprocess.run(
        [str(RESOURCE_MONITOR), '--workflow-setup-process', *map(str, args)],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'}, cwd='/', check=True, timeout=7,
    )
    receipt = json.loads(response.stdout)
    if receipt['protocol'] != 4:
        raise RuntimeError('Workflow setup control receipt changed')
    return receipt


def setup_cgroup_id(pid):
    prefix = '0::' + str(ROOT).removeprefix('/sys/fs/cgroup') + '/'
    membership = Path(f'/proc/{pid}/cgroup').read_text().strip()
    if not membership.startswith(prefix):
        raise RuntimeError('Workflow setup owner has no exact cgroup')
    return identifier(membership.removeprefix(prefix))


def setup_cgroup_record(gate, work_id, pid, ticks):
    group = ROOT / identifier(work_id)
    path = STATE / (work_id + '.json')
    record = read_json(path) if path.exists() else None
    if record != {
            'id': work_id, 'kind': 'terminal', 'leaderPid': pid, 'startTicks': ticks,
            'bootId': gate['bootId'], 'workflow': True, 'setupOwner': True}:
        # Only inventory removes groups and only after the kernel confirms they
        # are empty. A previously captured identity remains valid on lost ACK.
        if record is None and not group.exists():
            return None
        raise RuntimeError('Workflow setup cgroup ownership changed')
    return group


def require_live_setup_owner(gate, work_id, pid, ticks):
    group = setup_cgroup_record(gate, work_id, pid, ticks)
    require_workflow_dump_policy()
    expected = immutable(WORKFLOW_SETUP_OWNER)
    require_workflow_executable(expected)
    proc = Path(f'/proc/{pid}')
    owner = proc.stat()
    environment = (proc / 'environ').stat()
    identity = process_identity(pid)
    if (group is None or setup_cgroup_id(pid) != work_id or identity['startTicks'] != ticks
            or identity['state'] in {'Z', 'X'} or str(pid) not in (group / 'cgroup.procs').read_text().split()
            or (owner.st_uid, owner.st_gid) != (WORKFLOW_UID, WORKFLOW_UID)
            or environment.st_uid != 0 or environment.st_mode & 0o077
            or not os.path.samestat(expected, (proc / 'exe').stat())):
        raise RuntimeError('Workflow setup owner identity changed')
    return group


def workflow_recovery_state(gate, *, allow_codex=False):
    if os.getuid() != 0 or not workflow_guest():
        raise RuntimeError('Workflow recovery inspection is unavailable')
    if (gate['bootId'] != BOOT.read_text().strip() or gate['sealedBy'] is not None
            or type(gate['epoch']) is not int or gate['epoch'] < 0):
        raise RuntimeError('Workflow recovery gate changed')
    current = inventory(gate)
    if len(current['groups']) > 1:
        raise RuntimeError('Workflow workloads are still active')
    codex_only = False
    for record in current['groups']:
        work_id, pid, ticks = record['id'], record['leaderPid'], record['startTicks']
        if allow_codex and record.get('kind') == 'provider':
            pinned = workflow_native(record_provider(record))
            identity = native_process_identity(gate, work_id, pid, pinned)
            if (not exclusive_provider(ROOT / work_id, identity)
                    or native_process_identity(gate, work_id, pid, pinned) != identity):
                raise RuntimeError('Workflow provider descendants are still active')
            codex_only = True
            continue
        if record.get('kind') != 'terminal' or record.get('setupOwner') is not True:
            raise RuntimeError('Workflow workloads are still active')
        # The fixed owner retains its script FD through arm and recipe spawn.
        # Once closed it can only wait/park; a singleton cannot later fork a recipe.
        for _ in range(2):
            group = require_live_setup_owner(gate, work_id, pid, ticks)
            try:
                Path(f'/proc/{pid}/fd/3').lstat()
            except FileNotFoundError:
                pass
            else:
                raise RuntimeError('Workflow setup may still start a recipe')
            if (any(path.is_dir() for path in group.iterdir())
                    or set(map(int, (group / 'cgroup.procs').read_text().split())) != {pid}):
                raise RuntimeError('Workflow setup descendants are still active')
    if gate['bootId'] != BOOT.read_text().strip() or gate['sealedBy'] is not None:
        raise RuntimeError('Workflow recovery gate changed')
    if codex_only:
        return {**current, 'codexOnly': True}
    return {**current, 'recoverable': True}


def workflow_setup_control(args):
    if os.getuid() != 0 or not workflow_guest():
        raise RuntimeError('Workflow setup control is unavailable')
    operation = args[0]
    if operation == 'host' and len(args) == 1:
        return native_setup_control('host')
    if (operation, len(args)) not in {('capture', 2), ('arm', 3), ('stop', 3)}:
        raise ValueError('Invalid workflow setup control')
    pid = int(args[1])
    if pid <= 1:
        raise ValueError('Invalid workflow setup PID')
    if operation == 'capture':
        # node-pty may acknowledge before the launcher enters its cgroup. The
        # native readiness wait must leave the gate free for registration.
        receipt = native_setup_control('capture', pid)
        boot, ticks = receipt['identity'].split(':')
        if not receipt['owned'] or receipt['fullStop']:
            raise RuntimeError('Workflow setup capture is unavailable')
        work_id = setup_cgroup_id(pid)
        with locked() as gate:
            if boot != gate['bootId']:
                raise RuntimeError('Workflow setup boot changed')
            require_live_setup_owner(gate, work_id, pid, ticks)
        return {**receipt, 'identity': f'workflow-vm:{work_id}:{boot}:{ticks}'}
    prefix, work_id, boot, ticks = args[2].split(':')
    if prefix != 'workflow-vm' or not re.fullmatch(r'[0-9]{1,20}', ticks):
        raise ValueError('Invalid captured workflow setup identity')
    identifier(work_id)
    with locked() as gate:
        if boot != gate['bootId']:
            raise RuntimeError('Workflow setup boot changed')
        if operation == 'stop':
            group = setup_cgroup_record(gate, work_id, pid, ticks)
            if group is not None and group.exists() and populated(group):
                (group / 'cgroup.kill').write_text('1')
                wait_cgroup_event(group, 'populated', '0', seconds=5)
            return {'protocol': 4, 'identity': None, 'owned': True, 'fullStop': True, 'boot': None}
        if gate['sealedBy'] is not None:
            raise RuntimeError('Workload launches are sealed')
        group = require_live_setup_owner(gate, work_id, pid, ticks)
        try:
            receipt = native_setup_control('arm', pid, f'{boot}:{ticks}')
            if receipt['identity'] != f'{boot}:{ticks}':
                raise RuntimeError('Workflow setup arm identity changed')
        except Exception:
            # The owner may have received arm before the reply failed. Kill the
            # group before releasing the seal lock so it cannot start afterward.
            (group / 'cgroup.kill').write_text('1')
            wait_cgroup_event(group, 'populated', '0')
            raise
        return {**receipt, 'identity': args[2]}


COORDINATORS = ROOT.parent / 'launchpad-coordinators'
COORDINATOR_STATE = Path('/run/launchpad-coordinators')
SERVER = Path('/opt/launchpad/server/t3')
CLAUDE_MANAGED_SETTINGS = Path('/etc/claude-code/managed-settings.json')
WORKFLOW_CLAUDE_PROXY_ORIGIN = 'http://127.0.0.1:3775'
WORKFLOW_CLAUDE_PERMIT_ENV = 'LAUNCHPAD_WORKFLOW_CLAUDE_PERMIT'
RELAY_ORIGIN = re.compile(r'https://[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?::[0-9]{1,5})?\Z')


def immutable(path, directory=False):
    info = path.lstat()
    import stat
    valid_type = stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode)
    if not valid_type or info.st_uid != 0 or info.st_mode & 0o022 or (not directory and info.st_nlink != 1):
        raise RuntimeError('Coordinator ownership changed')
    return info


def coordinator_scope(value):
    keys = ('allocationId', 'operationId', 'threadId', 'generation')
    scope = {key: value[key] for key in keys}
    if (any(not isinstance(scope[key], str) or not scope[key] or len(scope[key]) > 1024 for key in keys[:-1])
            or type(scope['generation']) is not int or scope['generation'] < 1):
        raise ValueError('Invalid coordinator scope')
    return scope


def coordinator_id(scope):
    import hashlib
    return hashlib.sha256(json.dumps(coordinator_scope(scope), sort_keys=True, separators=(',', ':')).encode()).hexdigest()[:32]


def sync_json(path, value, mode=0o600):
    import tempfile
    fd, temporary = tempfile.mkstemp(prefix='.' + path.name, dir=path.parent)
    try:
        os.fchmod(fd, mode)
        with os.fdopen(fd, 'w') as output:
            json.dump(value, output)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
        directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


@contextlib.contextmanager
def coordinator_locked():
    if os.getuid() != 0:
        raise RuntimeError('Coordinator control requires root')
    immutable(COORDINATORS, True)
    immutable(COORDINATOR_STATE, True)
    with (COORDINATOR_STATE / 'lock').open('a+') as handle:
        os.fchmod(handle.fileno(), 0o600)
        fcntl.flock(handle, fcntl.LOCK_EX)
        yield


def coordinator_record(scope, boot_id):
    group_id = coordinator_id(scope)
    record_path = COORDINATOR_STATE / (group_id + '.json')
    immutable(record_path)
    record = read_json(record_path)
    if record['scope'] != coordinator_scope(scope) or record['bootId'] != boot_id or record['groupId'] != group_id:
        raise RuntimeError('Saved coordinator identity differs')
    group = COORDINATORS / group_id
    immutable(group, True)
    return group, record


def coordinator_admission(scope, require_restore_binding=False):
    binding = COORDINATOR_STATE / 'restore-binding.json'
    if binding.exists():
        immutable(binding)
        if coordinator_scope(read_json(binding)['boot']) != coordinator_scope(scope):
            raise RuntimeError('A newer restore owns coordinator admission')
    elif require_restore_binding:
        raise RuntimeError('Workflow restore has no native coordinator binding')


def claude_managed_settings(origin):
    if not RELAY_ORIGIN.match(origin):
        raise ValueError('LAUNCHPAD_RELAY_ORIGIN must be an https origin without credentials, path or query')
    return {
        'env': {
            'ANTHROPIC_BASE_URL': origin + '/v1/vm-inference/claude',
            'DISABLE_AUTOUPDATER': '1',
            'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC': '1',
        },
        'apiKeyHelper': str(SERVER) + ' __thread-vm-claude-pass',
        'allowedProviders': ['customEndpoint'],
        'skipWebFetchPreflight': True,
    }


def workflow_claude_managed_settings():
    return {
        'env': {
            'ANTHROPIC_BASE_URL': WORKFLOW_CLAUDE_PROXY_ORIGIN,
            'DISABLE_AUTOUPDATER': '1',
            'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC': '1',
        },
        'apiKeyHelper': '/usr/bin/printenv ' + WORKFLOW_CLAUDE_PERMIT_ENV,
        'allowedProviders': ['customEndpoint'],
        'skipWebFetchPreflight': True,
    }


def write_claude_managed_settings(settings):
    CLAUDE_MANAGED_SETTINGS.parent.mkdir(mode=0o755, exist_ok=True)
    immutable(CLAUDE_MANAGED_SETTINGS.parent, True)
    sync_json(CLAUDE_MANAGED_SETTINGS, settings, 0o644)


def workflow_guest():
    try:
        immutable(WORKFLOW_MARKER)
    except FileNotFoundError:
        return False
    immutable(WORKFLOW_MARKER.parent, True)
    if read_json(WORKFLOW_MARKER) != {'version': 1}:
        raise RuntimeError('Invalid workflow guest marker')
    return True


def exec_coordinator(command, workflow=False):
    import pwd
    owner = pwd.getpwnam('user')
    if workflow and (owner.pw_uid != COORDINATOR_UID or owner.pw_gid != COORDINATOR_UID):
        raise RuntimeError('Invalid workflow coordinator identity')
    os.setgroups([])
    os.setgid(owner.pw_gid)
    os.setuid(owner.pw_uid)
    os.environ.pop('LAUNCHPAD_COORDINATOR_SCOPE', None)
    os.environ.pop('LAUNCHPAD_RELAY_ORIGIN', None)
    os.environ.pop('LAUNCHPAD_WORKFLOW_GUEST', None)
    if workflow:
        os.environ.update(LAUNCHPAD_WORKFLOW_GUEST='1', PATH=TRUSTED_PATH)
    os.environ.update(HOME=owner.pw_dir, USER=owner.pw_name, LOGNAME=owner.pw_name)
    os.chdir(owner.pw_dir)
    os.execv(command[0], command)


def remove_shared_write(root):
    import stat
    info = root.lstat()
    if not stat.S_ISDIR(info.st_mode):
        raise RuntimeError('Shared tool directory changed')
    os.chmod(root, stat.S_IMODE(info.st_mode) & ~0o022)
    for _, directories, files, parent in os.fwalk(root):
        for name in directories + files:
            entry = os.stat(name, dir_fd=parent, follow_symlinks=False)
            if not stat.S_ISLNK(entry.st_mode):
                os.chmod(name, stat.S_IMODE(entry.st_mode) & ~0o022, dir_fd=parent)


def enroll_workflow():
    if os.getuid() != 0:
        raise RuntimeError('Workflow enrollment requires root')
    with coordinator_locked():
        remove_shared_write(SHARED_TOOLS)
        require_workflow_peer_support()
        for provider in NATIVES:
            _, executable, _ = pinned_native(provider)
            os.chown(executable, 0, COORDINATOR_UID)
            os.chmod(executable, WORKFLOW_NATIVE_MODE)
            workflow_native(provider)
        workspace = os.open('/workspace', os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY)
        try:
            info = os.fstat(workspace)
            if (info.st_uid, info.st_gid) != (COORDINATOR_UID, COORDINATOR_UID):
                raise RuntimeError('Invalid workflow workspace parent')
            os.fchmod(workspace, 0o755)
        finally:
            os.close(workspace)
        for path in ('/home/user', '/home/user/.launchpad', '/home/user/.codex'):
            directory = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY)
            try:
                info = os.fstat(directory)
                if (info.st_uid, info.st_gid) != (COORDINATOR_UID, COORDINATOR_UID):
                    raise RuntimeError('Invalid workflow coordinator directory')
                os.fchmod(directory, 0o700)
            finally:
                os.close(directory)
        WORKFLOW_MARKER.parent.mkdir(mode=0o755, exist_ok=True)
        immutable(WORKFLOW_MARKER.parent, True)
        # A private umask is appropriate for enrollment state, but the coordinator
        # must be able to traverse the root-owned directory containing this marker.
        WORKFLOW_MARKER.parent.chmod(0o755)
        if not workflow_guest():
            sync_json(WORKFLOW_MARKER, {'version': 1}, 0o644)
    exec_coordinator(['/usr/bin/flock', '--no-fork', '-x', '/home/user/.launchpad-enrollment.lock',
                      str(SERVER), '__thread-vm-enroll', '--base-dir', '/home/user/.launchpad'])


def run_coordinator(receipt, mode):
    import hashlib
    if not re.fullmatch(r'[a-f0-9]{64}', receipt) or mode not in {'initial', 'move', 'restore'}:
        raise ValueError('Invalid coordinator launch')
    workflow = workflow_guest()
    if workflow and mode == 'move':
        raise ValueError('Invalid workflow coordinator launch')
    scope = coordinator_scope(json.loads(os.environ['LAUNCHPAD_COORDINATOR_SCOPE']))
    write_claude_managed_settings(workflow_claude_managed_settings() if workflow
                                  else claude_managed_settings(os.environ.get('LAUNCHPAD_RELAY_ORIGIN', '')))
    with coordinator_locked():
        coordinator_admission(scope, require_restore_binding=workflow and mode == 'restore')
        immutable(SERVER)
        group_id = coordinator_id(scope)
        group = COORDINATORS / group_id
        record_path = COORDINATOR_STATE / (group_id + '.json')
        if group.exists():
            immutable(group, True)
            if populated(group):
                prior_group, prior = coordinator_record(scope, BOOT.read_text().strip())
                # A repeat start never creates a second coordinator.
                if process_identity(prior['pid'])['startTicks'] != prior['startTicks']:
                    raise RuntimeError('Coordinator leader changed')
                return
            group.rmdir()
        group.mkdir(mode=0o755)
        record = {'version': 1, 'scope': scope, 'groupId': group_id,
                  'bootId': BOOT.read_text().strip(), 'pid': os.getpid(),
                  'startTicks': process_identity(os.getpid())['startTicks'],
                  'executableSha256': hashlib.sha256(SERVER.read_bytes()).hexdigest()}
        (group / 'cgroup.procs').write_text(str(os.getpid()))
        sync_json(record_path, record, 0o644)
    command = ['/usr/bin/flock', '--nonblock', '--conflict-exit-code', '75', '--no-fork',
               '/home/user/.launchpad/thread-server.lock', str(SERVER), '__thread-vm-serve',
               '--receipt-sha256', receipt]
    if mode != 'initial':
        command.append('--' + mode)
    exec_coordinator(command, workflow)


def stop_coordinator(scope, boot_id):
    import hashlib, signal
    group, record = coordinator_record(scope, boot_id)
    own_group = Path('/proc/self/cgroup').read_text().strip().split('::', 1)[-1]
    if own_group == str(group).removeprefix('/sys/fs/cgroup') or own_group.startswith(str(group).removeprefix('/sys/fs/cgroup') + '/'):
        raise RuntimeError('Restore control cannot stop its own transport group')
    try:
        identity = process_identity(record['pid'])
    except FileNotFoundError:
        identity = None
    if identity is not None and identity['startTicks'] != record['startTicks']:
        if populated(group):
            raise RuntimeError('Coordinator PID was reused while children remain')
        return
    if identity is not None and identity['state'] not in {'Z', 'X'}:
        membership = Path(f"/proc/{record['pid']}/cgroup").read_text().strip().split('::', 1)[-1]
        if membership != str(group).removeprefix('/sys/fs/cgroup'):
            raise RuntimeError('Coordinator escaped its captured group')
        if (identity['startTicks'] != record['startTicks']
                or Path(f"/proc/{record['pid']}/exe").resolve() != SERVER.resolve()
                or hashlib.sha256(SERVER.read_bytes()).hexdigest() != record['executableSha256']):
            raise RuntimeError('Coordinator process identity changed')
        descriptor = os.pidfd_open(record['pid'])
        try:
            if process_identity(record['pid'])['startTicks'] != record['startTicks']:
                raise RuntimeError('Coordinator process changed before stop')
            signal.pidfd_send_signal(descriptor, signal.SIGTERM)
        finally:
            os.close(descriptor)
        try:
            wait_cgroup_event(group, 'populated', '0')
        except RuntimeError:
            pass
    if populated(group):
        (group / 'cgroup.kill').write_text('1')
        wait_cgroup_event(group, 'populated', '0')
    if populated(group):
        raise RuntimeError('Coordinator stop is unconfirmed')


def prepare_warm_restore(value):
    import hashlib
    boot, source = value['boot'], value['source']
    target_scope = coordinator_scope(boot)
    source_scope = coordinator_scope(source)
    if (boot['version'] != 1 or target_scope['threadId'] != source_scope['threadId']
            or target_scope['generation'] <= source_scope['generation']
            or target_scope['operationId'] == source_scope['operationId']
            or type(source['sealEpoch']) is not int or source['sealEpoch'] < 1):
        raise RuntimeError('Warm restore scope differs')
    source_operation = hashlib.sha256(source['captureOperationId'].encode()).hexdigest()[:32]
    target_operation = hashlib.sha256(boot['operationId'].encode()).hexdigest()[:32]
    with coordinator_locked(), locked() as gate:
        if gate['bootId'] != source['bootId'] or not inventory(gate)['stopped']:
            raise RuntimeError('Saved source is not stopped')
        rebound = gate.get('warmRestore') == value
        if rebound:
            if gate['sealedBy'] != target_operation or gate['epoch'] != source['sealEpoch'] + 1:
                raise RuntimeError('Restored workload gate changed')
        elif (gate['sealedBy'] != source_operation or gate['epoch'] != source['sealEpoch']):
            raise RuntimeError('Saved source seal differs')
        stop = gate.get('idleProviderStop')
        if not rebound and stop is not None:
            identity = stop['identity']
            if (identity['bootId'] != source['bootId']
                    or stop != idle_provider_stop_record(identity, source_operation)):
                raise RuntimeError('Saved provider stop belongs to another source')
        stop_coordinator(source_scope, source['bootId'])
        # Root-owned admission also blocks a late old start between this command
        # and identity rotation; the user-owned workload gate alone is insufficient.
        sync_json(COORDINATOR_STATE / 'restore-binding.json', value)
        if not rebound:
            # The source has no workloads. Its completed stop receipt must not
            # become part of the new operation's seal.
            gate.pop('idleProviderStop', None)
            gate.update(sealedBy=target_operation, epoch=source['sealEpoch'] + 1, warmRestore=value)
            sync_json(STATE / 'gate.json', gate, 0o600)
        # A retry also repairs a crash between atomic replacement and ownership.
        import pwd
        owner = pwd.getpwnam('user')
        os.chown(STATE / 'gate.json', owner.pw_uid, owner.pw_gid)
        return {'bootId': gate['bootId'], 'targetSealEpoch': gate['epoch'],
                'coordinatorStopped': True, 'sealRebound': True}


def main(args):
    action = args[0]
    if action == "initialize" and len(args) == 1:
        initialize()
        return
    if action == 'workflow-enroll' and len(args) == 1:
        enroll_workflow()
        return
    if action == 'coordinator-run' and len(args) == 3:
        run_coordinator(args[1], args[2])
        return
    if action == 'prepare-warm-restore' and len(args) == 1:
        print(json.dumps(prepare_warm_restore(json.load(sys.stdin))))
        return
    if action in {"run", "run-transfer", "run-workflow", "run-workflow-transfer"}:
        transfer = action in {"run-transfer", "run-workflow-transfer"}
        workflow = action in {"run-workflow", "run-workflow-transfer"}
        if workflow and (os.getuid() != COORDINATOR_UID or not workflow_guest()):
            raise RuntimeError('Workflow workload admission is unavailable')
        if transfer and workflow:
            _, boot_id, operation_id, epoch, work_id, kind, cwd, separator, *command = args
            identifier(operation_id)
            git_prefix = ["-c", "credential.helper=", "-c", "core.hooksPath=/dev/null",
                          "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false"]
            git_queries = {
                ("rev-parse", "--show-toplevel"),
                ("rev-parse", "--path-format=absolute", "--git-common-dir"),
                ("rev-parse", "--absolute-git-dir"),
                ("rev-parse", "HEAD^{commit}"),
                ("symbolic-ref", "--quiet", "--short", "HEAD"),
            }
            sealed_git = (cwd == "/workspace/project" and command and
                          command[0] in ("git", "/usr/bin/git") and
                          command[1:len(git_prefix) + 1] == git_prefix and
                          tuple(command[len(git_prefix) + 1:]) in git_queries)
            native_recovery = (cwd in {WORKFLOW_CODEX_HOME, WORKFLOW_CLAUDE_HOME} and len(command) == 4 and
                              command[:3] == ["/usr/bin/python3", "-IS", str(CHECKPOINT_READER)] and
                              command[3] in {"capture", "conversation-files"})
            if kind != "process" or not os.path.isabs(cwd) or not (sealed_git or native_recovery):
                raise ValueError("Invalid sealed workflow maintenance command")
        elif transfer:
            _, boot_id, operation_id, epoch, work_id, separator, *command = args
            identifier(operation_id)
            kind = "transfer"
        elif workflow:
            _, work_id, kind, cwd, separator, *command = args
            if cwd and not os.path.isabs(cwd):
                raise ValueError('Invalid workflow working directory')
        else:
            _, work_id, kind, separator, *command = args
        identifier(work_id)
        if ((not transfer and kind not in KINDS and not (workflow and kind == 'probe'))
                or separator != "--" or not command):
            raise ValueError("Invalid workload command")
        setup_owner = (workflow and kind == 'terminal'
                       and command[:3] == [str(RESOURCE_MONITOR), '--setup-owner-v4', '--script-file-v1'])
        if setup_owner and len(command) != 4:
            raise ValueError('Invalid workflow setup owner launch')
        provider = launch_provider(command[0]) if workflow and kind in {'provider', 'probe'} else None
        with locked() as gate:
            if (STATE / (work_id + '.publishing-closed')).exists():
                raise RuntimeError('The workflow publishing workload was closed')
            if transfer:
                if (gate["bootId"] != boot_id or gate["sealedBy"] != operation_id
                        or gate["epoch"] != int(epoch)):
                    raise RuntimeError("Transfer does not own the workload seal")
            elif gate["sealedBy"] is not None:
                raise RuntimeError("Workload launches are sealed")
            if time.monotonic() - gate.get("lastSweep", 0) >= 30:
                inventory(gate)
                gate["lastSweep"] = time.monotonic()
                write_json(STATE / "gate.json", gate)
            group = ROOT / work_id
            group.mkdir()  # An existing ID is never a retry invitation.
            write_json(STATE / (work_id + ".json"), {
                "id": work_id, "kind": "transfer" if transfer else kind, "leaderPid": os.getpid(),
                "bootId": gate["bootId"],
                "startTicks": process_identity(os.getpid())["startTicks"],
                **({"workflow": True} if workflow else {}),
                **({"setupOwner": True} if setup_owner else {}),
                **({"provider": provider} if provider else {}),
            })
            (group / "cgroup.procs").write_text(str(os.getpid()))
        # The native helper enters the requested workflow directory after dropping UID.
        if workflow:
            if setup_owner:
                require_workflow_dump_policy()
                require_workflow_executable(immutable(WORKFLOW_SETUP_OWNER))
                os.execv(WORKFLOW_EXEC, [WORKFLOW_EXEC, 'exec-setup-owner', cwd, command[3]])
            if kind == 'process' and command[0] in {'git', '/usr/bin/git'}:
                require_workflow_dump_policy()
                require_workflow_executable(immutable(WORKFLOW_GIT))
                os.execv(WORKFLOW_EXEC, [WORKFLOW_EXEC, 'exec-git', cwd, '--', *command[1:]])
            if kind == 'process' and command[:3] == ['/usr/bin/python3', '-IS', str(CHECKPOINT_READER)]:
                require_workflow_dump_policy()
                if (len(command) != 4 or command[3] not in {'capture', 'exclude', 'paths', 'conversation-files'}
                        or (command[3] == 'conversation-files'
                            and cwd not in {WORKFLOW_CODEX_HOME, WORKFLOW_CLAUDE_HOME})):
                    raise RuntimeError('Invalid workflow checkpoint reader launch')
                require_workflow_executable(immutable(CHECKPOINT_PYTHON))
                immutable(CHECKPOINT_READER)
                if command[3] == 'paths':
                    # Keep the scanner's Git child execute-only, like its Python parent.
                    require_workflow_executable(immutable(WORKFLOW_GIT))
                os.execv(WORKFLOW_EXEC, [WORKFLOW_EXEC, 'exec-checkpoint-reader', cwd, command[3]])
            if kind in {'provider', 'probe'}:
                require_workflow_dump_policy()
                _, executable, _ = workflow_native(provider)
                # No readable shell shim may run as the workload UID before
                # the execute-only native binary takes over the tracked PID.
                os.execv(WORKFLOW_EXEC, [WORKFLOW_EXEC, 'exec-provider' if provider == 'codex' else 'exec-claude-provider',
                                         cwd, '--', str(executable), *command[1:]])
            os.execv(WORKFLOW_EXEC, [WORKFLOW_EXEC, 'exec', cwd, '--', *command])
        os.execvpe(command[0], command, {**os.environ, 'PATH': TRUSTED_PATH} if workflow_guest() else os.environ)
    if action in {'provider-identity', 'stop-idle-provider', 'signal-workflow', 'stop-workflow-probe', 'verify-workflow-provider-peer', 'workflow-setup-control', 'stop-workflow-publishing'} and os.getuid() == COORDINATOR_UID and workflow_guest():
        os.execv(WORKFLOW_EXEC, [WORKFLOW_EXEC, *args])
    if (action, len(args)) in {('prepare-idle-provider', 5), ('inspect-idle-provider-stop', 4), ('recover-idle-provider-stop', 4)} and os.getuid() == COORDINATOR_UID and workflow_guest():
        os.execv(WORKFLOW_EXEC, [WORKFLOW_EXEC, *args])
    if action in {'workflow-recovery-state', 'workflow-activity-state'} and len(args) == 1 and os.getuid() == COORDINATOR_UID and workflow_guest():
        os.execv(WORKFLOW_EXEC, [WORKFLOW_EXEC, action])
    if action == 'workflow-setup-control':
        print(json.dumps(workflow_setup_control(args[1:])))
        return
    if action == 'stop-workflow-publishing' and len(args) == 2:
        if os.getuid() != 0 or not workflow_guest():
            raise RuntimeError('Workflow publishing cleanup is unavailable')
        import signal
        signal.alarm(8)
        work_id = identifier(args[1])
        with locked() as gate:
            # Deny a delayed launch with this exact ID after confirming it is stopped.
            (STATE / (work_id + '.publishing-closed')).touch()
            group = ROOT / work_id
            if group.exists() and populated(group):
                record = read_json(STATE / (work_id + '.json'))
                if (record.get('id') != work_id or record.get('bootId') != gate['bootId']
                        or record.get('kind') not in {'process', 'transfer'}):
                    raise RuntimeError('Unknown publishing workload')
                (group / 'cgroup.kill').write_text('1')
                wait_cgroup_event(group, 'populated', '0', seconds=5)
            print(json.dumps({'stopped': True}))
        return
    if action == 'stop-workflow-probe' and len(args) == 3:
        if os.getuid() != 0 or not workflow_guest():
            raise RuntimeError('Workflow probe cleanup is unavailable')
        # Bound the helper independently. The caller cannot signal it as root.
        import signal
        signal.alarm(4)
        with locked(blocking=False) as gate:
            if gate is None:
                status = 'busy'
            else:
                status = 'stopped' if stop_workflow_probe(gate, args[1], int(args[2])) else 'missing'
            print(json.dumps({'status': status}))
        return
    if action == 'provider-identity' and len(args) == 3:
        # This helper can run as root, so bound its own lifetime. Hash outside
        # the shared lock and recheck the exact file and process under the lock.
        import signal
        _, work_id, pid = args
        work_id, pid = identifier(work_id), int(pid)

        def identity_timeout(_signum, _frame):
            raise SystemExit(124)

        previous = signal.signal(signal.SIGALRM, identity_timeout)
        try:
            signal.alarm(55)
            provider = record_provider(read_json(STATE / (work_id + '.json')))
            verified = verify_native_executable(provider)
            with locked() as gate:
                print(json.dumps(native_identity(gate, work_id, pid, verified, provider)))
        finally:
            signal.alarm(0)
            signal.signal(signal.SIGALRM, previous)
        return
    with locked() as gate:
        if action in {'workflow-recovery-state', 'workflow-activity-state'} and len(args) == 1:
            print(json.dumps(workflow_recovery_state(gate, allow_codex=action == 'workflow-activity-state')))
            return
        if action == 'verify-workflow-provider-peer' and len(args) == 6:
            if os.getuid() != 0 or not workflow_guest():
                raise RuntimeError('Workflow socket attribution is unavailable')
            _, work_id, pid, start_ticks, listener_port, client_port = args
            matched = verify_workflow_provider_peer(gate, work_id, int(pid), start_ticks, int(listener_port), int(client_port))
            print(json.dumps({'matched': matched}))
            return
        if action == 'signal-workflow' and len(args) == 4:
            if os.getuid() != 0 or not workflow_guest():
                raise RuntimeError('Workflow signaling is unavailable')
            _, work_id, pid, signal_name = args
            print(json.dumps({'signalled': signal_workflow(gate, work_id, int(pid), signal_name)}))
            return
        if action == 'recover-idle-provider-stop' and len(args) == 4:
            if os.getuid() != 0 or not workflow_guest():
                raise RuntimeError('Workflow provider stop recovery is unavailable')
            _, operation, boot, epoch = args
            print(json.dumps(recover_idle_provider_stop(gate, identifier(operation), boot, int(epoch))))
            return
        if (action, len(args)) in {('stop-idle-provider', 4), ('prepare-idle-provider', 5), ('inspect-idle-provider-stop', 4)}:
            _, operation, work_id, raw = args[:4]
            expected = json.loads(raw)
            if expected['groupId'] != identifier(work_id):
                raise ValueError('Unexpected owned group')
            operation = identifier(operation)
            if action == 'stop-idle-provider':
                print(json.dumps(stop_idle_provider(gate, expected, operation)))
                return
            if os.getuid() != 0 or not workflow_guest():
                raise RuntimeError('Workflow provider stop control is unavailable')
            marker_nonce = identifier(args[4]) if action == 'prepare-idle-provider' else None
            receipt = inspect_idle_provider_stop(gate, expected, operation)
            if marker_nonce is not None and receipt['status'] == 'refused':
                import signal

                def cancelled(_signum, _frame):
                    raise SystemExit(74)

                previous = signal.signal(signal.SIGTERM, cancelled)
                try:
                    stop = stop_idle_provider(gate, expected, operation, marker_nonce=marker_nonce)
                finally:
                    signal.signal(signal.SIGTERM, previous)
                receipt = ({'status': 'reserved'} if stop['admitted']
                           else inspect_idle_provider_stop(gate, expected, operation))
            print(json.dumps(receipt))
            return
        if action in {"seal", "reopen", "stop"} and len(args) == 3:
            _, boot_id, operation_id = args
            identifier(operation_id)
            if boot_id != gate["bootId"]:
                raise RuntimeError("Stale workload boot")
            if action in {"seal", "stop"}:
                if gate["sealedBy"] not in {None, operation_id}:
                    raise RuntimeError("Another operation sealed these workloads")
                if gate["sealedBy"] is None:
                    gate["epoch"] += 1
                gate["sealedBy"] = operation_id
            else:
                if gate["sealedBy"] != operation_id:
                    raise RuntimeError("Only the owning operation may reopen workloads")
                refusal = gate.get('idleProviderRefusal')
                if ('idleProviderPreparation' in gate or (refusal is not None
                        and refusal['operation'] == operation_id and refusal['epoch'] == gate['epoch'] - 1)):
                    raise RuntimeError('Recover the interrupted provider stop before reopening workloads')
                stop = gate.get('idleProviderStop')
                if stop is not None:
                    identity = stop['identity']
                    if (identity['bootId'] != boot_id or stop != idle_provider_stop_record(identity, operation_id)):
                        raise RuntimeError('Provider stop belongs to another operation')
                    group = ROOT / identifier(identity['groupId'])
                    # Keep the receipt until the guest has proved the writer exited.
                    if group.exists() and populated(group):
                        raise RuntimeError('Provider stop has not finished')
                gate["epoch"] += 1
                gate["sealedBy"] = None
                gate.pop('idleProviderStop', None)
            write_json(STATE / "gate.json", gate)
            if action == "stop":
                # Only recognized groups from this boot are targets. The gate
                # prevents a concurrent launch while the kernel kills children.
                print(json.dumps(stop_workloads(gate)))
                return
        elif action != "inspect" or len(args) != 1:
            raise ValueError("Invalid workload action")
        print(json.dumps(inventory(gate)))


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except Exception:
        # Arguments/environment can contain provider credentials; never echo them.
        print("Launchpad workload tracking failed; execution remains unconfirmed.", file=sys.stderr)
        sys.exit(74)
