---
name: deploy-launchpad-beta
description: Roll out a specified Launchpad revision to the existing wp-worker01 Linux beta relay and AMD64 E2B runner. Use for an in-place beta update or a preflight of that update.
---

# Deploy the Launchpad Linux beta

Use the single checkout at `~/launchpad-beta` on `wp-worker01` and the existing Compose project `launchpad-beta`. A request to prepare, inspect, or explain a release ends before changing the host. A Linux rollout does not include publishing a Git branch, releasing a desktop app, or triggering a production issue.

## Before the switch

1. Resolve the requested revision to a full commit SHA locally. For a request like “yesterday's build,” recover the exact SHA from the build record. Ask if it is ambiguous. Verify the selected commit contains the in-place command and its helpers before touching the server checkout. Compare it with the running relay image and the clean Linux checkout. Inspect the intervening migration and infrastructure changes. If the branch advances during the build, keep the selected SHA. An unexpected dirty checkout or a migration incompatible with the running release needs a decision before switching.
2. Connect as `wpadmin` through the company VPN. Public relay health only proves that the Cloudflare route is reachable. If SSH times out, check VPN reachability. If the host accepts the key but signing times out, reuse a working SSH control connection when available or request one fresh 1Password approval for the server. An SSH login and a sudo ticket are separate.
3. Stage the selected Git object without advancing the checkout. The update command takes the deployment lock before fetching or fast-forwarding. When the Linux user lacks GitHub access, fetch the exact commit from a verified Git bundle through the authorized SSH connection, then remove the bundle. Leave checkout and merge to the updater. On the first update from a checkout that predates this command, use the [first-update instructions](../../../infra/beta/README.md) to start the selected commit's entry point under the same lock.
4. Check disk space on the E2B filesystem and available **unreserved hugepages** before building. A fresh runner build requires 16 GiB free on each filesystem backing the template store and build cache. Account for the disposable proof VM and existing guests when checking memory. Free RAM alone does not measure available hugepages. A low-disk warning calls for the [snapshot collector's read-only report](../../../docs/operations/e2b-snapshot-cleanup.md). Reclaim verified unused artifacts within the requested maintenance scope. Preserve active VMs and retained snapshots. Report the shortfall if cleanup is insufficient.

For a preflight-only request, stop before fetching or advancing the checkout. These commands on the host show the checkout, available disk, and the hugepage pool without printing credentials:

```sh
cd "$HOME/launchpad-beta"
git status --short --branch
git rev-parse HEAD
df -h /var/lib/e2b/storage/templates /var/lib/e2b/storage/build-cache
grep -E '^(HugePages_(Free|Rsvd)|Hugepagesize):' /proc/meminfo
```

## Run the in-place update

Run from the existing checkout as the deployment user. Substitute the full SHA captured above. If `vp` is missing from this shell, load the user's installed `~/.config/vite-plus/env` first.

```sh
cd "$HOME/launchpad-beta"
bash scripts/deploy-beta.sh --update-existing --revision <full-commit-sha>
```

If sudo requires the operator's terminal, give them the one command with the actual SHA. They enter their password there. Once they say it started, monitor that attempt. Keep the existing E2B services, PostgreSQL and tunnel running. The no-argument [bootstrap command](../../../infra/beta/README.md) has broader effects, including recreating the tunnel. The in-place updater compares the candidate Compose definition with the one in the running image. A change to that definition needs a reviewed infrastructure rollout. Resolve a reported mismatch before retrying.

- **Config drift.** The private deployment input is `~/.config/launchpad-beta/beta.env` (or its XDG equivalent). The running relay uses the generated files in `/var/lib/launchpad-beta`. An earlier preflight caught a stale input that would have disabled Linear admission and dropped the selected organization. Compare by key, report differing names only, and resolve which settings are intended before updating. Keep credentials, raw Docker environment output, and database URLs out of terminal transcripts and chat.
- **Guest firewall.** NetBird uses `wt0` on this host. A previous full bootstrap rejected three extra live rules. Use the existing-host verifier. An unfamiliar difference needs investigation. Preserve the active table and its verification record. Never flush the firewall or accept a new fingerprint just to pass deployment.
- **Runner build failure.** Read the E2B build receipt and orchestrator error for the failed build ID. The last Dockerfile instruction and the generic “internal error” can mask hugepage or disk exhaustion. Correct the measured cause before retrying. Keep the previous runner available until the candidate passes.
- **Migration failure.** Check the migration helper's reported outcome. If the migration outcome is uncertain, keep the rollout files and investigate. If the migration succeeded and the relay failed to start or pass health checks, retry the same update command with the selected revision or a compatible descendant containing the relay fix. Recovery verifies the recorded database state, services, and runner before starting the relay. The new public deployment ID confirms that attempt. See the [recovery conditions](../../../infra/beta/README.md).

## Confirm the version that actually went live

Verify the running relay container's image revision, the E2B runner build ID and its matching AMD64 workflow proof. Check the public `/health` response through the existing tunnel: its `x-launchpad-deployment-id` must match this rollout, with thread VM provisioning and workflow execution enabled. Compare VM capacity, auto-pause and Linear admission with their preflight values. A healthy response from the previous release can look identical without the deployment ID.

Report the selected commit, runner build ID, and what was exercised. A reused runner proof, a fresh disposable-VM test, and an end-to-end user workflow are different results. Remove temporary transfer files after success. Retire only superseded relay images confirmed unused by the deploy helper.
