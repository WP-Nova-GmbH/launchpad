# Deploy the internal beta

Use a clean checkout on the AMD64 Linux host as the deployment user with
sudo access. The host needs [E2B's native prerequisites](../../docs/operations/e2b-host-setup.md#prepare-the-linux-host),
Docker Compose 2.30 or newer, `jq`, `openssl`, and [`vp`](../../docs/operations/development.md#first-checkout).
Keep E2B's host-network listeners private with the host or upstream firewall.
The deployment installs the separate guest firewall and uses E2B's stock host setup.

Create a named Cloudflare tunnel with a published application route from the
beta hostname to `http://127.0.0.1:8610`. Use a hostname directly under its active
Cloudflare zone. The separate Cloudflare API token needs Cloudflare Tunnel Edit
for the account and Zone Read and DNS Edit for the zone. Launchpad uses it to
create VM routes and the deployment discovers the account from the zone.
Use the beta Clerk instance and its `t3-relay` JWT template with audience `t3-code-relay`.
[Tunnel setup](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/get-started/create-remote-tunnel/)
· [Clerk setup](../../docs/operations/connect-setup.md#jwt-template)

```sh
config="${XDG_CONFIG_HOME:-$HOME/.config}/launchpad-beta/beta.env"
test -e "$config" || install -D -m 0600 infra/beta/beta.env.example "$config"
```

Fill the five values in that file once. If the compute host has a public address
behind NAT, set `E2B_HOST_ADDRESSES` to its complete list of private and public
addresses. Then deploy:

```sh
./scripts/deploy-beta.sh
```

Use `--env-file /path/to/beta.env` for another private config file. The command
builds the checked-out relay commit, prepares stock E2B, verifies the AMD64
runner, applies database migrations, and checks public relay health. The relay
database uses host port `5433`, and E2B uses `5434`. Host port `5432` is available
for llima-web. The relay and connector readiness endpoints use loopback ports
`8610` and `8611`. Relay state is stored under `/var/lib/launchpad-beta` and its
database uses the `launchpad-beta_postgres` Docker volume.

For routine code updates on `wp-worker01`, run this from `~/launchpad-beta`:

```sh
./scripts/deploy-beta.sh --update-existing --revision <full-commit-sha>
```

The command takes the host lock, fetches the commit if needed, and fast-forwards
the existing checkout before building. Leave the checkout at its current revision
until the command takes the lock. A fresh runner build requires 16 GiB free on
the filesystems backing E2B's templates and build cache. If space is short, use
the [snapshot cleanup report](../../docs/operations/e2b-snapshot-cleanup.md) to identify unused layers.

On the **first update from an older checkout**, fetch the selected commit from
the Launchpad origin or a verified Git bundle. Set `revision` to its full SHA
and run the entry point directly from that Git object:

```bash
set -o pipefail
git show "${revision}:scripts/deploy-beta.sh" | bash -s -- --update-existing --revision "$revision"
```

If migrations completed but the new relay failed its health check, rerun the
update command with the same SHA or a descendant containing the relay fix.
Recovery requires the same migration files, Compose definition, runner inputs,
and matching database and host state. It reuses the verified runner, starts the
relay, and checks its new public deployment ID before clearing the recovery
files. An unconfirmed migration or unexpected change needs investigation. Keep
`/var/lib/launchpad-beta/.relay-update` in place while investigating.
See the [Linux beta deployment skill](../../.agents/skills/deploy-launchpad-beta/SKILL.md)
for preflight and verification.

The full setup command above also applies intentional configuration changes on a
stock host. Review the current installation and private configuration first.
The script reuses the existing PostgreSQL volume and E2B deployment.
It reuses the verified runner when its source and build inputs match. After the
public health check passes, it removes superseded beta relay images that have no
containers. E2B templates and VM snapshots are retained.
It keeps the existing host VM limit and auto-pause setting. Set
`E2B_MAX_RUNNING_VMS` or `RELAY_THREAD_VM_AUTO_PAUSE_ENABLED` in `beta.env` to
change them. A fresh deployment defaults to one VM slot with auto-pause off.
The relay stops briefly for database migrations after the runner is verified.
If migration fails and the database confirms rollback, the script restarts the
previous relay.
After a host reboot, rerun it to restore the E2B host prerequisites. Once the
beta is up, connect the GitHub App, Codex account, and Linear workflow source
in Launchpad. Enable Linear admission after verifying webhook delivery.

The relay refuses a Claude gateway that resolves to a private address, and it
resolves names through public DNS. When the gateway is reachable only from the
company network, set `RELAY_CLAUDE_GATEWAY_PRIVATE_HOSTS=<host>=<address>` in
`beta.env`. The relay then connects to that address for that host name only,
on port 443. A gateway on another port needs `<host>:<port>=<address>`.
Admins still enter the gateway's https address in Launchpad.
