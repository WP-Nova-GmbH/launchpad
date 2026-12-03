#!/usr/bin/env python3
"""Read-only checks for updating the relay on the existing beta compute host."""
import json
from pathlib import Path
import re
import runpy
import shutil
import sys

E2B = Path(__file__).resolve().parents[1] / "e2b"
stock = runpy.run_path(str(E2B / "verify-stock-runtime.py"))
run = stock["run"]


def verify_firewall():
    policy = Path("/etc/launchpad/host-firewall.nft")
    for installed, name in ((policy, "host-firewall.nft"),
                            (Path("/usr/local/libexec/launchpad-host-firewall"), "host-firewall.py"),
                            (Path("/etc/systemd/system/launchpad-thread-vm-firewall.service"),
                             "launchpad-thread-vm-firewall.service")):
        stock["root_file"](installed)
        if installed.read_bytes() != (E2B / name).read_bytes():
            raise ValueError("The installed guest firewall differs from this release")
    run("systemctl", "is-active", "--quiet", "launchpad-thread-vm-firewall.service")
    verify_active_rules()


def verify_active_rules():
    fingerprint = runpy.run_path(str(E2B / "host-firewall.py"))["rules_fingerprint"]
    listing = ["nft", "--json", "list", "table", "inet", "launchpad_thread_vm"]

    def isolated_rules(additions=""):
        # Only the disposable network namespace receives these nft commands.
        result = run("unshare", "--net", "--", "sh", "-ec",
                     'nft --file /etc/launchpad/host-firewall.nft; nft --file -; exec "$@"',
                     "sh", *listing, input=additions)
        return fingerprint(json.loads(result))

    live = fingerprint(json.loads(run(*listing)))
    if live == isolated_rules():
        return
    netbird = (
        'insert rule inet launchpad_thread_vm input iifname "wt0" counter accept\n'
        'insert rule inet launchpad_thread_vm forward iifname "wt0" counter accept\n'
        'insert rule inet launchpad_thread_vm forward oifname "wt0" ct state established,related counter accept\n'
    )
    if live != isolated_rules(netbird):
        raise ValueError("The active firewall differs from both approved beta policies")
    run("systemctl", "is-active", "--quiet", "netbird.service")
    status = json.loads(run("netbird", "status", "--json"))
    link, = json.loads(run("ip", "-details", "-json", "link", "show", "dev", "wt0"))
    if not shutil.which("wg"):
        raise ValueError("Install the WireGuard wg utility to verify NetBird ownership of wt0")
    public_key = run("wg", "show", "wt0", "public-key").strip()
    if (link["linkinfo"]["info_kind"] != "wireguard" or "UP" not in link["flags"]
            or status["management"]["connected"] is not True
            or not re.fullmatch(r"[A-Za-z0-9+/]{43}=", public_key)
            or status["publicKey"] != public_key):
        raise ValueError("wt0 is not the active NetBird WireGuard interface")


def verify(directory):
    directory, receipt = stock["load"](directory)
    command = stock["compose"](directory, receipt)
    config = json.loads(run(*command, "--profile", "*", "config", "--format", "json"))
    stock["verify_configuration"](receipt, config)
    with stock["maintenance_lock"]():
        stock["verify_maintenance"](directory, receipt)
        orchestrator = stock["verify_exclusive_host"](receipt, config)
        if not orchestrator:
            raise ValueError("Expected the running stock E2B orchestrator")
        environment = json.loads(run("docker", "inspect", "--format", "{{json .Config.Env}}", orchestrator))
        if any(value.startswith("NETWORK_VETH_PREFIX=") and value not in ("NETWORK_VETH_PREFIX=", "NETWORK_VETH_PREFIX=e2b-")
               for value in environment):
            raise ValueError("The running guest interface prefix differs from the firewall policy")
        owner = Path("/var/lib/e2b/launchpad-stock-runtime-owner")
        binary = Path("/var/lib/e2b/bin/orchestrator")
        stock["root_file"](owner)
        stock["root_file"](binary)
        if (owner.read_text().strip() != f"{receipt['composeProject']}:{receipt['sourceCommit']}:{receipt['orchestratorSha256']}"
                or stock["sha"](binary) != receipt["orchestratorSha256"]):
            raise ValueError("The running E2B host differs from its stock build receipt")
        stock["verify_kernel"](config)
        verify_firewall()
        ids = [orchestrator]
        for service in ("api", "client-proxy"):
            cid = run(*command, "ps", "--status", "running", "--quiet", service).strip()
            if not re.fullmatch(r"[a-f0-9]{64}", cid):
                raise ValueError(f"Expected one running E2B {service}")
            image = run("docker", "inspect", "--format", "{{.Image}}", cid).strip()
            if image != receipt["images"][service]["id"]:
                raise ValueError(f"The running E2B {service} image differs from the build receipt")
            ids.append(cid)
        return " ".join(ids)


if __name__ == "__main__":
    try:
        print(verify(sys.argv[1]))
    except (OSError, KeyError, ValueError, TypeError) as error:
        # Docker/NetBird responses may contain credentials. Only our own diagnostics are public.
        sys.exit(f"Beta compute preflight failed: {error}" if type(error) is ValueError
                 and not isinstance(error, json.JSONDecodeError) else "Beta compute preflight failed")
