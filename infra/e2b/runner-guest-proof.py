import os,sys,json,subprocess,tempfile,selectors,time,urllib.request,pathlib,shutil,stat


def verify_native_tools():
    pty_script = """
const pty = require('/opt/launchpad/server/node_modules/node-pty');
const terminal = pty.spawn('/bin/bash', ['-c', 'printf runner-pty-ok'], { cwd: '/workspace' });
let output = '';
const deadline = setTimeout(() => {
  terminal.kill();
  process.exit(2);
}, 10_000);
terminal.onData((data) => { output += data; });
terminal.onExit(({ exitCode }) => {
  clearTimeout(deadline);
  if (exitCode !== 0 || !output.includes('runner-pty-ok')) process.exit(1);
});
"""
    terminal = subprocess.run(
        ["node", "-e", pty_script], capture_output=True, text=True, timeout=15,
    )
    if terminal.returncode != 0:
        raise RuntimeError(f"Native PTY failed (exit {terminal.returncode}): {terminal.stderr.strip()}")

    commands = [
        {"type": "configure", "version": 3, "rootPid": os.getpid(), "sampleIntervalMs": 0},
        {"type": "processTable", "version": 3, "requestId": "runner-proof"},
        {"type": "shutdown", "version": 3},
    ]
    monitor = subprocess.run(
        ["/opt/launchpad/server/resource-monitor/t3-resource-monitor"],
        input="".join(json.dumps(command) + "\n" for command in commands),
        capture_output=True,
        text=True,
        timeout=10,
    )
    if monitor.returncode != 0:
        raise RuntimeError(
            f"Native resource monitor failed (exit {monitor.returncode}): {monitor.stderr.strip()}"
        )
    if not any(
        event.get("type") == "processTable"
        and event.get("version") == 3
        and event.get("requestId") == "runner-proof"
        for event in map(json.loads, monitor.stdout.splitlines())
    ):
        raise RuntimeError("Native resource monitor did not return the requested process table")


assert os.getuid()==1000
if sys.argv[1:] == ["--native-tools-only"]:
    verify_native_tools()
    sys.exit(0)

architecture=os.uname().machine
expected_architecture=os.environ['LAUNCHPAD_EXPECTED_ARCHITECTURE']
assert architecture==expected_architecture, f'Expected {expected_architecture} runner, booted {architecture}'
def immutable_image_file(name):
 path=pathlib.Path(name)
 assert path.is_absolute() and path.resolve(strict=True)==path, f'Indirect image path: {path}'
 info=path.lstat()
 assert stat.S_ISREG(info.st_mode) and info.st_uid==0 and not info.st_mode&0o022, f'Writable image file: {path}'
 for parent in path.parents:
  info=parent.stat()
  assert stat.S_ISDIR(info.st_mode) and info.st_uid==0 and not info.st_mode&0o022, f'Writable image directory: {parent}'
 return path
# Inspect the finalized image, after E2B's post-Dockerfile configuration has run.
for name in ('/opt/launchpad/bin/launchpad-workload','/opt/launchpad/bin/launchpad-activity',
             '/opt/launchpad/node/bin/codex','/opt/launchpad/node/bin/claude','/opt/launchpad/node/bin/node',
             '/opt/launchpad/bin/cloudflared','/opt/launchpad/server/t3',
             '/opt/launchpad/install.sh'):
 immutable_image_file(name)
immutable_image_file(str(pathlib.Path('/usr/bin/python3').resolve(strict=True)))
native=json.loads(immutable_image_file('/opt/launchpad/codex-native.json').read_text())
immutable_image_file(native['executable'])
inventory=json.loads(subprocess.run(['/opt/launchpad/bin/launchpad-workload','inspect'],check=True,capture_output=True,text=True,timeout=10).stdout)
assert inventory['stopped'] and inventory['sealedBy'] is None, 'workload tracker did not initialize at boot'
import hashlib
assert hashlib.sha256(pathlib.Path('/opt/launchpad/install.sh').read_bytes()).hexdigest()==os.environ['LAUNCHPAD_INSTALLER_SHA256']
assert hashlib.sha256(pathlib.Path('/opt/launchpad/bin/launchpad-workload').read_bytes()).hexdigest()==os.environ['LAUNCHPAD_WORKLOAD_SHA256']
assert hashlib.sha256(pathlib.Path('/etc/systemd/system/launchpad-workloads.service').read_bytes()).hexdigest()==os.environ['LAUNCHPAD_WORKLOAD_SERVICE_SHA256']
claude_native=json.loads(immutable_image_file('/opt/launchpad/claude-native.json').read_text())
assert claude_native['version']=='2.1.337'
claude_executable=immutable_image_file(claude_native['executable'])
assert claude_executable.lstat().st_nlink==1, f'Hardlinked image file: {claude_executable}'
assert hashlib.sha256(claude_executable.read_bytes()).hexdigest()==claude_native['sha256']
assert pathlib.Path('/workspace').is_dir() and os.access('/workspace',os.W_OK)
assert not pathlib.Path('/run/e2b/team-api-key').exists()
assert not any(os.environ.get(k) for k in ('E2B_API_KEY','CLERK_SECRET_KEY','DATABASE_URL'))
resources=json.loads(os.environ['LAUNCHPAD_EXPECTED_RESOURCES'])
assert os.cpu_count()==resources['cpuCount'], f'Unexpected vCPU count: {os.cpu_count()}'
mem_kib=int(next(line.split()[1] for line in pathlib.Path('/proc/meminfo').read_text().splitlines() if line.startswith('MemTotal:')))
# Linux reserves a small part of the configured RAM for its kernel.
assert resources['memoryMB']*1024*0.95 <= mem_kib <= resources['memoryMB']*1024, f'Unexpected guest RAM: {mem_kib} KiB'
fs=os.statvfs('/workspace')
free_bytes=fs.f_bavail*fs.f_frsize
assert 0 < resources['minUsableDiskMb'] <= resources['minFreeDiskMb']
assert free_bytes >= resources['minUsableDiskMb']*1024*1024, f'Runner did not retain its requested free disk space: {free_bytes} bytes'
versions={}
for exe in ['launchpad-server','node','codex','claude','pnpm','git','gh','cloudflared']:
 p=subprocess.run([exe,'--version'],capture_output=True,text=True,check=True,timeout=15)
 versions[exe]=p.stdout.strip().splitlines()[0]
assert versions['node']=='v26.8.2'
assert versions['codex']=='codex-cli 0.159.3'
assert versions['claude']=='2.1.337 (Claude Code)'
assert versions['pnpm']=='11.10.0'
assert versions['cloudflared'].startswith('cloudflared version 2026.5.2 ')
# SDK commands need not inherit template ENV; the server also resolves tools on PATH.
for tool, expected in [('node','/opt/launchpad/node/bin/node'),('codex','/opt/launchpad/node/bin/codex'),
                       ('claude','/opt/launchpad/node/bin/claude'),
                       ('cloudflared','/opt/launchpad/bin/cloudflared')]:
 assert pathlib.Path(shutil.which(tool)).resolve()==pathlib.Path(expected), f'Unexpected tool on PATH: {tool}'
verify_native_tools()
# Exercise the packaged enrollment command against a guest-loopback relay fixture.
# Actual relay signature, access and retry transactions have separate PG tests.
import http.server,threading,base64
scope={'allocationId':'runner-proof-allocation','threadId':'runner-proof-thread','repositoryId':'runner-proof-repository','generation':2}
seen=[]
class EnrollmentRelay(http.server.BaseHTTPRequestHandler):
 def log_message(self,*args):pass
 def do_POST(self):
  try:
   assert self.path=='/v1/thread-vms/enroll'
   request=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
   parts=request['proof'].split('.')
   payload=json.loads(base64.urlsafe_b64decode(parts[1]+'='*(-len(parts[1])%4)))
   assert payload['seed']=='runner-fixture-seed'
   assert payload['allocationId']==scope['allocationId']
   assert payload['operationId']=='runner-fixture-operation'
   seen.append((payload['environmentId'],payload['environmentPublicKey']))
   if len(seen)==1:
    self.close_connection=True
    return
   body=json.dumps({'environmentId':payload['environmentId'],'scope':scope,'relayIssuer':origin,'cloudMintPublicKey':'fixture-public-key','environmentCredential':'runner-fixture-credential'}).encode()
   self.send_response(200);self.send_header('Content-Type','application/json');self.send_header('Content-Length',str(len(body)));self.end_headers();self.wfile.write(body)
  except Exception:
   self.send_error(500)
relay=http.server.ThreadingHTTPServer(('127.0.0.1',0),EnrollmentRelay)
origin=f'http://127.0.0.1:{relay.server_port}'
relay_thread=threading.Thread(target=relay.serve_forever,daemon=True);relay_thread.start()
enrollment_home=tempfile.mkdtemp(prefix='launchpad-enrollment-smoke-')
payload=json.dumps({'version':1,'operationId':'runner-fixture-operation','scope':scope,'relayUrl':origin,'relayIssuer':origin,'seed':'runner-fixture-seed'})+'\n'
try:
 def enroll():
  return subprocess.run(['launchpad-server','__thread-vm-enroll','--base-dir',enrollment_home],input=payload,capture_output=True,text=True,timeout=30)
 failed=enroll();assert failed.returncode!=0, 'Lost enrollment response must not succeed'
 first=enroll();second=enroll()
 assert first.returncode==0 and second.returncode==0, 'Packaged enrollment retry failed'
 assert len(seen)==2 and seen[0]==seen[1], 'Enrollment retry changed its identity or contacted relay again'
 assert first.stdout==second.stdout, 'Enrollment retry changed its receipt'
 receipt=json.loads(first.stdout)
 assert receipt['enrolled'] and receipt['threadId']==scope['threadId'] and receipt['generation']==scope['generation']
 for result in (failed,first,second):
  assert 'runner-fixture-seed' not in result.stdout+result.stderr and 'runner-fixture-credential' not in result.stdout+result.stderr, 'Enrollment leaked fixture credentials'
finally:
 relay.shutdown();relay.server_close();relay_thread.join(timeout=5)

root=tempfile.mkdtemp(prefix='launchpad-runner-smoke-')
env={**os.environ,'T3CODE_LOG_LEVEL':'Debug','T3CODE_HOME':root,'T3CODE_NO_BROWSER':'1','T3CODE_EXECUTOR_SELF_UPDATE':'0'}
p=subprocess.Popen(['launchpad-server','serve','--host','127.0.0.1','--port','3773','--base-dir',root,'--no-browser'],cwd='/workspace',env=env,stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
logs=pathlib.Path(root)/'startup.log';logs.touch(mode=0o600)
try:
 sel=selectors.DefaultSelector();sel.register(p.stdout,selectors.EVENT_READ)
 deadline=time.monotonic()+60;buffer=b''
 with logs.open('ab') as f:
  while b'startup phase: complete' not in buffer:
   remaining=deadline-time.monotonic()
   assert remaining>0, 'server readiness deadline; private startup log retained in guest'
   assert sel.select(remaining), 'server readiness deadline'
   chunk=os.read(p.stdout.fileno(),65536)
   assert chunk, 'server exited before readiness; private startup log retained in guest'
   f.write(chunk);f.flush();buffer+=chunk
 with urllib.request.urlopen('http://127.0.0.1:3773/',timeout=10) as response:
  assert response.status==200 and b'<html' in response.read().lower(), 'bundled web client unavailable'
 db=pathlib.Path(root)/'userdata/state.sqlite'
 assert db.exists(), 'server database missing'
 print(json.dumps({'architecture':architecture,'versions':versions,'resources':{'cpuCount':os.cpu_count(),'memoryKiB':mem_kib,'freeDiskBytes':free_bytes},'workloadTracking':True,'pty':True,'resourceMonitor':True,'serverReady':True,'bundledClient':True,'managementCredentialsAbsent':True,'packagedEnrollment':True,'enrollmentLostReplyRecovery':True,'uid':os.getuid()}))
finally:
 p.terminate()
 try:p.wait(timeout=15)
 except subprocess.TimeoutExpired:p.kill();p.wait(timeout=5)
