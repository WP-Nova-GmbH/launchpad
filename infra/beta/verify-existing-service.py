#!/usr/bin/env python3
"""Compare resolved Compose inputs to a running beta container without logging secrets."""
import json
import subprocess
import sys


def environment(entries):
    return dict(entry.split("=", 1) for entry in entries or [])


def compose_service(rendered, service):
    # Compose config doubles every dollar in its final JSON so it can be reused as input.
    # Reverse that encoding only on the Compose output, never on Docker's runtime values.
    return json.loads(rendered.replace("$$", "$"))["services"][service]


def verify(service, spec, container, image):
    config = container["Config"]
    labels = config["Labels"]
    if (not container["State"]["Running"] or labels.get("com.docker.compose.project") != "launchpad-beta"
            or labels.get("com.docker.compose.service") != service or config["Image"] != spec["image"]):
        raise ValueError(f"The running beta {service} has a different owner or image")
    expected = environment(image["Config"].get("Env"))
    expected.update(spec.get("environment", {}))
    if expected != environment(config["Env"]):
        raise ValueError(f"The running beta {service} environment differs from its state files")
    host = container["HostConfig"]
    if host["NetworkMode"] != spec.get("network_mode", "launchpad-beta_default"):
        raise ValueError(f"The running beta {service} network differs from its configuration")
    if (host.get("Dns") or []) != (spec.get("dns") or []):
        raise ValueError(f"The running beta {service} DNS servers differ from its configuration")
    mounts = {(item["Type"], item.get("Name") if item["Type"] == "volume" else item["Source"],
               item["Destination"], item["RW"]) for item in container["Mounts"]}
    wanted = {(item["type"], "launchpad-beta_" + item["source"] if item["type"] == "volume" else item["source"],
               item["target"], not item.get("read_only", False)) for item in spec.get("volumes", [])}
    if mounts != wanted:
        raise ValueError(f"The running beta {service} mounts differ from its configuration")
    if service == "postgres" and host["PortBindings"] != {"5432/tcp": [{"HostIp": "127.0.0.1", "HostPort": "5433"}]}:
        raise ValueError("The running beta database has a different host binding")


def inspect(*args):
    return json.loads(subprocess.check_output(["docker", *args], stderr=subprocess.DEVNULL))[0]


if __name__ == "__main__":
    try:
        service, cid = sys.argv[1:]
        spec = compose_service(sys.stdin.read(), service)
        container = inspect("inspect", cid)
        verify(service, spec, container, inspect("image", "inspect", container["Image"]))
    except (OSError, KeyError, TypeError, ValueError, subprocess.SubprocessError) as error:
        sys.exit(str(error) if type(error) is ValueError and str(error).startswith("The running beta")
                 else "Could not verify the running beta service configuration")
