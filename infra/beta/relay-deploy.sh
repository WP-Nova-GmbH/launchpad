# Sourced by the beta deployment after checking for a clean checkout.
runner_source_fingerprint() {
  # Include the runner's web bundle and its license inputs outside apps/web.
  git ls-tree -r -z "$1" -- \
    package.json pnpm-lock.yaml pnpm-workspace.yaml patches tsconfig.base.json vite.config.ts \
    third-party-licenses.config.json apps/server apps/web \
    apps/desktop/package.json apps/desktop/gnome-extension/bundle.json \
    assets packages native/resource-monitor native/libghostty-vt/LICENSE scripts/package.json scripts/lib \
    scripts/apply-web-brand-assets.ts \
    scripts/build-vm-image.ts scripts/build-cli-archive.ts scripts/build-desktop-artifact.ts \
    scripts/smoke-cli-archive.ts infra/e2b/template infra/e2b/runner-guest-proof.py \
    infra/e2b/workflow-isolation-proof.py infra/e2b/workflow-model-proof.py infra/relay/package.json \
    infra/relay/scripts/e2b-build-template.mjs infra/relay/scripts/e2b-runner-smoke.mjs \
    infra/relay/scripts/e2b-smoke-metadata.ts infra/relay/scripts/e2b-verify-runner.mjs \
    infra/relay/src/machines infra/relay/src/threads/ThreadVmWorkflowModelProof.ts |
    sha256sum | cut -d ' ' -f 1
}

relay_migration_fingerprint() {
  beta_compose exec -T postgres sh -euc '
    PGPASSWORD="$POSTGRES_PASSWORD" PGCONNECT_TIMEOUT=5 PGOPTIONS="-c statement_timeout=5000" \
      psql -XAtq -v ON_ERROR_STOP=1 -h 127.0.0.1 -U launchpad_relay -d launchpad_relay -c "$1"
  ' sh 'SELECT md5(jsonb_agg(to_jsonb(m) ORDER BY id)::text) FROM drizzle.relay_migrations AS m'
}

migrate_beta_relay() {
  local database_url=$1 previous_relay before after active_migration
  local migration_container=launchpad-beta-relay-migrate
  active_migration="$(sudo -n docker ps -aq --filter "name=^/$migration_container$")"
  [[ -z "$active_migration" ]] || die "An earlier migration container still exists ($migration_container)."
  previous_relay="$(beta_compose ps --status running --quiet relay)"
  if [[ -n "$previous_relay" ]]; then
    before="$(relay_migration_fingerprint)" && [[ "$before" =~ ^[a-f0-9]{32}$ ]] ||
      die 'Could not verify the current migration state. The relay is still running.'
    beta_compose stop relay
  fi

  # Pass the URL privately on stdin and publish the new env only after migration.
  if printf '%s\n' "$database_url" |
    beta_compose run --rm --no-deps -T --name "$migration_container" \
      --workdir /opt/launchpad/infra/relay relay \
      bash -euc 'IFS= read -r RELAY_DATABASE_URL; export RELAY_DATABASE_URL; exec pnpm exec drizzle-kit migrate'; then
    return
  fi

  # Drizzle commits changes and the corresponding migration records in one transaction.
  if [[ -n "$previous_relay" ]]; then
    if active_migration="$(sudo -n docker ps -q --filter "name=^/$migration_container$")" &&
      [[ -z "$active_migration" ]] && after="$(relay_migration_fingerprint)" &&
      [[ "$after" == "$before" ]]; then
      if sudo -n docker start "$previous_relay" >/dev/null; then
        die 'Database migration failed. The previous beta relay was restarted.'
      fi
      die 'Database migration failed. Could not restart the previous beta relay.'
    fi
    die 'Database migration failed. Its rollback could not be verified, so the previous beta relay is stopped.'
  fi
  die 'Database migration failed. Check the migration output before retrying.'
}

retire_beta_relay_images() {
  local selected=$1 images image used
  images="$(sudo -n docker image ls --format '{{.Repository}}:{{.Tag}}' launchpad-beta-relay)" || return
  while IFS= read -r image; do
    [[ "$image" != "$selected" && "$image" =~ ^launchpad-beta-relay:(beta|[a-f0-9]{40})$ ]] || continue
    used="$(sudo -n docker ps -aq --filter "ancestor=$image")" || return
    [[ -z "$used" ]] || continue
    sudo -n docker image rm --no-prune "$image" || return
  done <<< "$images"
}
