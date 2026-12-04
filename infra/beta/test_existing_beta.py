import copy
import importlib.util
import json
from pathlib import Path
import unittest
from unittest.mock import patch


def module(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + ".py"))
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result


service = module("verify-existing-service")
compute = module("verify-existing-compute")


class ExistingServiceTests(unittest.TestCase):
    def setUp(self):
        self.spec = {
            "image": "launchpad-beta-relay:abc", "environment": {"LINEAR_WORKFLOW_ORGANIZATION_ID": "private=value"},
            "network_mode": "host", "volumes": [{"type": "bind", "source": "/state", "target": "/relay"}],
        }
        self.image = {"Config": {"Env": ["PATH=/bin"]}}
        self.container = {
            "Config": {"Image": self.spec["image"], "Env": ["PATH=/bin", "LINEAR_WORKFLOW_ORGANIZATION_ID=private=value"],
                       "Labels": {"com.docker.compose.project": "launchpad-beta", "com.docker.compose.service": "relay"}},
            "HostConfig": {"NetworkMode": "host"}, "State": {"Running": True},
            "Mounts": [{"Source": "/state", "Destination": "/relay", "Type": "bind", "RW": True}],
        }

    def test_compares_real_state_with_live_environment_including_image_defaults(self):
        service.verify("relay", self.spec, self.container, self.image)
        for changes in ({"LINEAR_WORKFLOW_ORGANIZATION_ID": "stale-secret"}, {},
                        {"LINEAR_WORKFLOW_ORGANIZATION_ID": "private=value", "NEW": "secret"}):
            with self.subTest(changes=list(changes)):
                spec = {**self.spec, "environment": changes}
                with self.assertRaisesRegex(ValueError, "environment differs") as raised:
                    service.verify("relay", spec, self.container, self.image)
                self.assertNotIn("secret", str(raised.exception))
                self.assertNotIn("private=value", str(raised.exception))

    def test_refuses_a_different_state_mount(self):
        self.container["Mounts"][0]["Source"] = "/another"
        with self.assertRaisesRegex(ValueError, "mounts differ"):
            service.verify("relay", self.spec, self.container, self.image)

    def test_compares_literal_dollars_in_compose_secrets_and_image_defaults(self):
        rendered_spec = {**self.spec, "environment": {"TOKEN": "first$$part$$$$tail$$"}}
        rendered = json.dumps({"services": {"relay": rendered_spec}})
        spec = service.compose_service(rendered, "relay")
        self.image["Config"]["Env"] = ["DEFAULT=unchanged$$value", "TOKEN=image-default"]
        self.container["Config"]["Env"] = ["DEFAULT=unchanged$$value", "TOKEN=first$part$$tail$"]
        service.verify("relay", spec, self.container, self.image)

        # A missing literal dollar is real drift even when other dollars still match.
        self.container["Config"]["Env"][1] = "TOKEN=first$part$tail$"
        with self.assertRaisesRegex(ValueError, "^The running beta relay environment differs from its state files$"):
            service.verify("relay", spec, self.container, self.image)

    def test_checks_dns_resolvers_in_order_and_accepts_daemon_defaults(self):
        host = self.container["HostConfig"]
        for default in (None, []):
            host["Dns"] = default
            service.verify("relay", self.spec, self.container, self.image)

        resolvers = ["1.1.1.1", "1.0.0.1"]
        self.spec["dns"] = resolvers
        host["Dns"] = resolvers
        service.verify("relay", self.spec, self.container, self.image)
        for different in ([], ["192.0.2.53"], resolvers[::-1]):
            with self.subTest(dns=different):
                host["Dns"] = different
                with self.assertRaisesRegex(ValueError, "DNS servers differ"):
                    service.verify("relay", self.spec, self.container, self.image)


class ExistingFirewallTests(unittest.TestCase):
    def firewall(self, variant, wt0_address="100.100.73.30"):
        table = {"table": {"family": "inet", "name": "launchpad_thread_vm"}}
        guest = {"rule": {"chain": "input", "expr": ["guest policy"]}}
        stock = {"nftables": [table, guest]}
        netbird = {"nftables": [table, {"rule": {"chain": "input", "expr": ["NetBird"]}}, guest]}
        changed = copy.deepcopy(netbird)
        changed["nftables"][-1] = {"rule": {"chain": "input", "expr": ["changed guest policy"]}}
        live = {"stock": stock, "netbird": netbird, "other": changed}[variant]
        calls = []

        def run(*cmd, input=None):
            calls.append(cmd[0])
            if cmd[0] == "unshare":
                self.assertEqual(cmd[1:4], ("--net", "--", "sh"))
                if input:
                    self.assertEqual(input.splitlines(), [
                        'insert rule inet launchpad_thread_vm input iifname "wt0" counter accept',
                        'insert rule inet launchpad_thread_vm forward iifname "wt0" counter accept',
                        'insert rule inet launchpad_thread_vm forward oifname "wt0" ct state established,related counter accept',
                    ])
                return json.dumps(netbird if input else stock)
            if cmd[0] == "nft":
                self.assertEqual(cmd[1:], ("--json", "list", "table", "inet", "launchpad_thread_vm"))
                return json.dumps(live)
            if cmd[0] == "systemctl":
                self.assertEqual(cmd[1:], ("is-active", "--quiet", "netbird.service"))
                return ""
            if cmd[0] == "netbird":
                return json.dumps({"management": {"connected": True}, "netbirdIp": "100.100.73.30/16"})
            if cmd == ("ip", "-details", "-json", "addr", "show", "dev", "wt0"):
                return json.dumps([{"flags": ["UP"], "linkinfo": {"info_kind": "wireguard"}, "addr_info": [
                    {"family": "inet", "local": wt0_address, "prefixlen": 16},
                    {"family": "inet6", "local": "fe80::1", "prefixlen": 64},
                ]}])
            self.fail("Unexpected command")

        with patch.object(compute, "run", run):
            compute.verify_active_rules()
        return calls

    def test_stock_and_verified_netbird_rules(self):
        self.assertNotIn("netbird", self.firewall("stock"))
        self.assertIn("ip", self.firewall("netbird"))

    def test_rejects_an_extra_rule_or_a_different_wireguard_interface(self):
        with self.assertRaisesRegex(ValueError, "approved beta policies"):
            self.firewall("other")
        with self.assertRaisesRegex(ValueError, "WireGuard interface"):
            self.firewall("netbird", wt0_address="100.100.73.31")


if __name__ == "__main__":
    unittest.main()
