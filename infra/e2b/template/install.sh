#!/bin/bash
set -euo pipefail

# E2B executes RUN through a login shell, which resets the image's ENV PATH.
# Keep installation in one process and one native snapshot layer.
export PATH=/opt/launchpad/bin:/opt/launchpad/node/bin:/usr/sbin:/usr/bin:/sbin:/bin

runner_arch=$(cat /opt/launchpad-package/runner-arch)
machine=$(uname -m)
case "$runner_arch:$machine" in
  arm64:aarch64)
    node_arch=arm64
    node_sha256=81d8f0fdea9dcd3bfdcfeafc5f8359c151f097e9880b0007c0645ca670d07971
    cloudflared_sha256=5a4e8ce2701105271412059f44b6a0bf1ae4542b4d98ff3180c0c019443a5815
    codex_native_integrity=sha512-84C1yhAI+i0hqh77Akp/Ma09Z4d5oLKcZKqW1WZpEDh8bKbNvvbNEd6pE+GMUe2Kwg7jCbuvkRNH1zgK+SCM3Q==
    claude_native_integrity=sha512-qsDicYqT3y0KDVh2mIJ0fqRDC/We1cHG9dPAEcL4lf0VqnETKIQT1BBePi0VzP75EbcROI0sZckPNVsDKIn2Mg==
    ;;
  amd64:x86_64)
    node_arch=x64
    node_sha256=40e1d3225c1c9ae9a2671c98ecb9857e4d5555026394f348645676798840d5c5
    cloudflared_sha256=5286698547f03df745adb2355f04c12dde52ef425491e81f433642d695521886
    codex_native_integrity=sha512-xlHydfOksnNt/qz4BEVFvjMWunweaVSNtha/DkVUwWZnVZxbqiJwsXSl2iZDk04b6k/g0OI7jU06XqzHB2s5og==
    claude_native_integrity=sha512-Wce/AADPVSsX4txVsbtajQ8dHgqUZo5JP6DskT91BUHEMsnzlO4oodZMXpc8skllMfIdj6s3sd6ClGQ6ebnOAg==
    ;;
  *)
    printf 'Runner architecture %s does not match E2B guest architecture %s.\n' "$runner_arch" "$machine" >&2
    exit 1
    ;;
esac

# pnpm's WSL probe otherwise triggers systemd's binfmt automount after restore.
ln -sf /dev/null /etc/systemd/system/proc-sys-fs-binfmt_misc.automount
umount --no-canonicalize --lazy /proc/sys/fs/binfmt_misc
apt-get update
apt-get install -y --no-install-recommends bash ca-certificates curl git gh libatomic1 openssh-client python3 ripgrep tar util-linux xz-utils
rm -rf /var/lib/apt/lists/*

# Stock finalization makes /usr/local writable; trusted tools stay under /opt.
mkdir -p /opt/launchpad/bin /opt/launchpad/node
curl --fail --silent --show-error --location "https://nodejs.org/dist/v26.8.2/node-v26.8.2-linux-$node_arch.tar.xz" -o /tmp/node.tar.xz
printf '%s  /tmp/node.tar.xz\n' "$node_sha256" | sha256sum --check --strict
tar -xJf /tmp/node.tar.xz --strip-components=1 --no-same-owner -C /opt/launchpad/node
rm /tmp/node.tar.xz
npm_package() {
  curl --fail --silent --show-error --location "https://registry.npmjs.org/$1" -o "/tmp/${1##*/}"
  node -e 'const [file, integrity] = process.argv.slice(1);
const digest = require("node:crypto").createHash("sha512").update(require("node:fs").readFileSync(file)).digest("base64");
if ("sha512-" + digest !== integrity) throw Error("Unexpected npm package " + file);' "/tmp/${1##*/}" "$2"
}
npm_package @openai/codex/-/codex-0.159.3.tgz sha512-hg4nlqCwRb87GocxNnHvz4sadOrdJ71mO0a4CUYWXjAozJe2gtuAdRFldKGSQXw9m7SgR4ydis12KDVVPgzDkQ==
npm_package "@openai/codex/-/codex-0.159.3-linux-$node_arch.tgz" "$codex_native_integrity"
npm_package pnpm/-/pnpm-11.10.0.tgz sha512-C3+LmAYAMZBMAX46QesYehbUDuuCm5XE+MsDaBdh/Eq1PdIZEVubRH9NzhoFohR2RGHn03AzkqnzL5URzoyGyA==
npm install --global --no-audit --no-fund --os=none /tmp/codex-0.159.3.tgz /tmp/pnpm-11.10.0.tgz
codex_native=/opt/launchpad/node/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-$node_arch
mkdir -p "$codex_native"
tar -xzf "/tmp/codex-0.159.3-linux-$node_arch.tgz" --strip-components=1 --no-same-owner --no-same-permissions -C "$codex_native"
rm /tmp/codex-0.159.3.tgz "/tmp/codex-0.159.3-linux-$node_arch.tgz" /tmp/pnpm-11.10.0.tgz
npm cache clean --force

# Exec the native harness in the tracked PID rather than its npm Node wrapper.
node --input-type=module - "$node_arch" "$machine" <<'JAVASCRIPT'
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
const root = "/opt/launchpad/node/lib/node_modules/@openai/codex";
const require = createRequire(root + "/package.json");
const [nodeArch, machine] = process.argv.slice(2);
const pkg = require.resolve(`@openai/codex-linux-${nodeArch}/package.json`);
if (JSON.parse(fs.readFileSync(root + "/package.json")).version !== "0.159.3" ||
    JSON.parse(fs.readFileSync(pkg)).version !== `0.159.3-linux-${nodeArch}`)
  throw Error("Unexpected native package");
const executable = fs.realpathSync(path.join(path.dirname(pkg), `vendor/${machine}-unknown-linux-musl/bin/codex`));
if (!executable.startsWith("/opt/launchpad/node/lib/node_modules/") || !/^[a-zA-Z0-9@/._-]+$/.test(executable))
  throw Error("Unexpected native executable");
fs.mkdirSync("/opt/launchpad", { recursive: true });
fs.writeFileSync("/opt/launchpad/codex-native.json", JSON.stringify({
  version: "0.159.3", executable,
  sha256: createHash("sha256").update(fs.readFileSync(executable)).digest("hex"),
}), { mode: 0o644 });
fs.unlinkSync("/opt/launchpad/node/bin/codex");
const shim = [
  "#!/bin/sh",
  "export CODEX_MANAGED_PACKAGE_ROOT=" + root,
  "unset CODEX_MANAGED_BY_BUN CODEX_MANAGED_BY_PNPM CODEX_MANAGED_BY_VITE_PLUS",
  "export CODEX_MANAGED_BY_NPM=1",
  'exec ' + executable + ' "$@"',
  "",
].join("\n");
fs.writeFileSync("/opt/launchpad/node/bin/codex", shim, { mode: 0o755 });
JAVASCRIPT
codex --version

npm_package @anthropic-ai/claude-code/-/claude-code-2.1.337.tgz sha512-JuH7xI6IzMtpOGblBFQMN9kAWw9WHT5HV8qkg2ITNAjV/57NdLyGASQAfm01lNDl5tnRcP1DHnB+m+sVmQ4GCw==
npm_package "@anthropic-ai/claude-code-linux-$node_arch/-/claude-code-linux-$node_arch-2.1.337.tgz" "$claude_native_integrity"
npm install --global --no-audit --no-fund --ignore-scripts --os=none /tmp/claude-code-2.1.337.tgz
claude_native=/opt/launchpad/node/lib/node_modules/@anthropic-ai/claude-code/node_modules/@anthropic-ai/claude-code-linux-$node_arch
mkdir -p "$claude_native"
tar -xzf "/tmp/claude-code-linux-$node_arch-2.1.337.tgz" --strip-components=1 --no-same-owner --no-same-permissions -C "$claude_native"
rm /tmp/claude-code-2.1.337.tgz "/tmp/claude-code-linux-$node_arch-2.1.337.tgz"
npm cache clean --force
node --input-type=module - "$node_arch" <<'CLAUDE_JAVASCRIPT'
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
const root = "/opt/launchpad/node/lib/node_modules/@anthropic-ai/claude-code";
const require = createRequire(root + "/package.json");
const [nodeArch] = process.argv.slice(2);
const pkg = require.resolve(`@anthropic-ai/claude-code-linux-${nodeArch}/package.json`);
if (JSON.parse(fs.readFileSync(root + "/package.json")).version !== "2.1.337" ||
    JSON.parse(fs.readFileSync(pkg)).version !== "2.1.337")
  throw Error("Unexpected native package");
const executable = fs.realpathSync(path.join(path.dirname(pkg), "claude"));
if (!executable.startsWith("/opt/launchpad/node/lib/node_modules/") || !/^[a-zA-Z0-9@/._-]+$/.test(executable))
  throw Error("Unexpected native executable");
if (fs.statSync(executable).nlink !== 1)
  throw Error("Native executable must not be hardlinked");
fs.writeFileSync("/opt/launchpad/claude-native.json", JSON.stringify({
  version: "2.1.337", executable,
  sha256: createHash("sha256").update(fs.readFileSync(executable)).digest("hex"),
}), { mode: 0o644 });
fs.unlinkSync("/opt/launchpad/node/bin/claude");
const shim = [
  "#!/bin/sh",
  "export DISABLE_AUTOUPDATER=1",
  'exec ' + executable + ' "$@"',
  "",
].join("\n");
fs.writeFileSync("/opt/launchpad/node/bin/claude", shim, { mode: 0o755 });
CLAUDE_JAVASCRIPT
claude --version

# Same pinned connector asset as packages/shared/src/relayClient.ts.
curl --fail --silent --show-error --location "https://github.com/cloudflare/cloudflared/releases/download/2026.5.2/cloudflared-linux-$runner_arch" -o /opt/launchpad/bin/cloudflared
printf '%s  /opt/launchpad/bin/cloudflared\n' "$cloudflared_sha256" | sha256sum --check --strict
chmod 0755 /opt/launchpad/bin/cloudflared
cloudflared --version

# The explicit build context contains only the verified server and image helpers.
cd /opt/launchpad-package
sha256sum --check --strict server.sha256
install -m0444 -o root -g root runner-build-tag /opt/launchpad/runner-build-tag
rm runner-build-tag
mkdir -p /opt/launchpad/server
tar -xzf server.tar.gz --strip-components=1 --no-same-owner -C /opt/launchpad/server
chmod -R a+rX /opt/launchpad/server
rm server.tar.gz server.sha256
test -f /opt/launchpad/server/client/index.html
/opt/launchpad/server/t3 --version
codex --version
pnpm --version

id user >/dev/null 2>&1 || useradd --create-home --uid 1000 --shell /bin/bash user
test "$(id -u user)" = 1000 && test "$(id -g user)" = 1000
groupadd --gid 10001 launchpad-workflow
useradd --create-home --uid 10001 --gid 10001 --shell /usr/sbin/nologin launchpad-workflow
chmod 0700 /home/launchpad-workflow
# Keep selected skills across cold restore, which replaces the coordinator's home.
# The isolated Agent can read its skill paths, but cannot replace the staged files.
install -d -m0710 -o user -g launchpad-workflow /var/lib/launchpad/organization-skills
install -d -m0700 -o launchpad-workflow -g launchpad-workflow /home/launchpad-workflow/.codex
install -d -m0700 -o launchpad-workflow -g launchpad-workflow /home/launchpad-workflow/.claude
mkdir -p /workspace /home/user/.launchpad /home/user/.codex /home/user/.claude
chown user:user /workspace /home/user/.launchpad /home/user/.codex /home/user/.claude
ln -s /opt/launchpad/server/t3 /opt/launchpad/bin/launchpad-server
install -m0644 /opt/launchpad-package/install.sh /opt/launchpad/install.sh
install -m0755 /opt/launchpad-package/activity.py /opt/launchpad/bin/launchpad-activity
install -m0755 /opt/launchpad-package/workload.py /opt/launchpad/bin/launchpad-workload
install -m0644 /opt/launchpad-package/workflow-checkpoint-reader.py /opt/launchpad/bin/launchpad-workflow-checkpoint-reader.py
install -m0751 -o root -g user "$(readlink -f /usr/bin/python3)" /opt/launchpad/bin/launchpad-workflow-reader-python
test "$(/usr/bin/git --exec-path)" = /usr/lib/git-core
install -m0751 -o root -g user "$(readlink -f /usr/bin/git)" /opt/launchpad/bin/launchpad-workflow-git
install -m0751 -o root -g user /opt/launchpad/server/resource-monitor/t3-resource-monitor /opt/launchpad/bin/launchpad-workflow-setup-owner
install -m0644 /opt/launchpad-package/launchpad-workloads.service /etc/systemd/system/launchpad-workloads.service
mkdir -p /etc/systemd/system/multi-user.target.wants
ln -s /etc/systemd/system/launchpad-workloads.service /etc/systemd/system/multi-user.target.wants/launchpad-workloads.service

# envd command sessions need not inherit the image PATH.
for tool in node npm npx pnpm pnpx codex claude; do
  ln -s /opt/launchpad/node/bin/$tool /usr/bin/$tool
done
for tool in launchpad-server launchpad-workload launchpad-activity cloudflared; do
  ln -s /opt/launchpad/bin/$tool /usr/bin/$tool
done

# Project dependency installs may compile native modules through node-gyp.
apt-get update
apt-get install -y --no-install-recommends build-essential
rm -rf /var/lib/apt/lists/*
cc -std=c17 -O2 -Wall -Wextra -Werror -fstack-protector-strong -D_FORTIFY_SOURCE=2 \
  -Wl,-z,relro,-z,now -o /opt/launchpad-package/workflow-exec /opt/launchpad-package/workflow-exec.c
install -m4750 -o root -g user /opt/launchpad-package/workflow-exec /opt/launchpad/bin/launchpad-workload-exec

# Verify the final tools as the runtime user without retaining another snapshot.
runuser -u user -- env PATH="$PATH" HOME=/home/user bash -euc '
  cd /workspace
  test "$(id -u)" = 1000
  launchpad-server --version
  claude --version
  test -r /opt/launchpad/server/client/index.html
  make --version
  c++ --version
  exec python3 - --native-tools-only
' < /opt/launchpad-package/runner-guest-proof.py
cd /
rm -rf /opt/launchpad-package
