# Sourced only for --update-existing, with the regular deploy lock held before use.
running_beta_service() {
  local service=$1 id
  id=$(beta_compose ps --status running --quiet "$service") || return 1
  [[ "$id" =~ ^[0-9a-f]{64}$ ]] || die "Expected one running beta $service."
  beta_compose config --format json 2>/dev/null |
    sudo -n python3 infra/beta/verify-existing-service.py "$service" "$id" || return 1
  printf '%s\n' "$id"
}

check_existing_settings() {
  local record key value postgres_password mounted_token tunnel_pid
  local -A live=()
  record=$(sudo -n docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$previous_relay") || return 1
  while IFS= read -r value; do
    [[ "$value" =~ ^([A-Za-z_][A-Za-z_0-9]*)=(.*)$ ]] && live[${BASH_REMATCH[1]}]=${BASH_REMATCH[2]}
  done <<< "$record"
  old_deployment_id=${live[DEV_RELAY_DEPLOYMENT_ID]:-}
  [[ "$old_deployment_id" =~ ^[0-9a-f]{32}$ ]] || die 'The running relay has no beta deployment ID.'
  for key in CLERK_PUBLISHABLE_KEY CLERK_SECRET_KEY CLOUDFLARE_API_TOKEN "${integration_keys[@]}"; do
    [[ "${live[$key]:-}" == "${config[$key]:-}" ]] || die "beta.env differs from the running relay for $key."
  done
  for key in E2B_HOST_ADDRESSES E2B_MAX_RUNNING_VMS; do
    [[ ! ${config[$key]+set} || "${live[$key]:-}" == "${config[$key]}" ]] ||
      die "beta.env differs from the running relay for $key."
  done
  [[ "${live[DEV_RELAY_ISSUER]:-}" == "$relay_url" && "${live[E2B_PUBLIC_RELAY_URL]:-}" == "$relay_url" &&
     "${live[E2B_API_URL]:-}" == http://127.0.0.1:3000 && "${live[E2B_SANDBOX_URL]:-}" == http://127.0.0.1:3002 &&
     "${live[E2B_MAX_RUNNING_VMS]:-}" == "$max_running_vms" &&
     "${live[RELAY_THREAD_VM_AUTO_PAUSE_ENABLED]:-false}" == "$auto_pause_enabled" ]] ||
    die 'The running relay has different public, compute, or host policy settings.'
  postgres_password=$(sudo -n docker exec "$postgres_id" printenv POSTGRES_PASSWORD) || return 1
  database_url=${live[DEV_RELAY_DATABASE_URL]:-}
  [[ "$postgres_password" =~ ^[a-f0-9]{48}$ &&
     "$database_url" == "postgres://launchpad_relay:$postgres_password@127.0.0.1:5433/launchpad_relay" ]] ||
    die 'The relay database settings differ from the running beta PostgreSQL service.'
  tunnel_pid=$(sudo -n docker inspect --format '{{.State.Pid}}' "$tunnel_id") || return 1
  [[ "$tunnel_pid" =~ ^[1-9][0-9]*$ ]] || die 'The beta tunnel has no running process.'
  mounted_token=$(sudo -n cat "/proc/$tunnel_pid/root/run/secrets/tunnel.token") || return 1
  [[ "$mounted_token" == "${config[BETA_TUNNEL_TOKEN]}" && "$mounted_token" == "$(sudo -n cat "$state_dir/tunnel.token")" ]] ||
    die 'The running tunnel token and beta configuration differ.'
}

verify_existing_compute() {
  sudo -n python3 infra/beta/verify-existing-compute.py "$runtime_dir"
}

verify_recovery_runner() {
  local staged=$rollout_dir/new-runner.env
  [[ "$e2b_key" == "$(sudo -n sed -n 's/^E2B_API_KEY=//p' "$staged")" ]] ||
    die 'Recovery selected a different E2B team from the verified rollout.'
  template_ref=$(sudo -n sed -n 's/^E2B_TEMPLATE_REF=//p' "$staged")
  build_id=$(sudo -n sed -n 's/^E2B_TEMPLATE_BUILD_ID=//p' "$staged")
  model_proof=$(sudo -n sed -n 's/^E2B_WORKFLOW_MODEL_PROOF=//p' "$staged")
  (
    umask 077
    inputs=$(mktemp -d) || exit 1
    trap 'rm -f -- "$inputs/key" "$inputs/proof"; rmdir -- "$inputs"' EXIT
    printf '%s\n' "$e2b_key" > "$inputs/key" &&
      printf '%s\n' "$model_proof" > "$inputs/proof" &&
      E2B_API_KEY_FILE="$inputs/key" vp env exec node infra/relay/scripts/e2b-verify-runner.mjs \
        "$template_ref" "$build_id" "$inputs/proof" >/dev/null
  ) || die 'The staged runner or its workflow proof could not be verified against E2B.'
}

recovery_context() {
  # Bind recovery to the same installation, private input and staged runner proof.
  { printf '%s\n' "$config_digest" "$postgres_id" "$tunnel_id" "$compute_ids"
    sudo -n sha256sum -- "$state_dir/"{relay.env,postgres.env,tunnel.token} \
      "$rollout_dir/"{provisioned.env,runner.env,new-provisioned.env,new-runner.env}
  } | sha256sum | cut -d ' ' -f 1
}

check_recovery() {
  local record migrated_revision migrations context current image provisioned_hash
  record=$(sudo -n cat "$rollout_dir/migration-complete") ||
    die 'No confirmed migration receipt. Inspect the interrupted rollout before recovery.'
  read -r migrated_revision migrations context <<< "$record"
  [[ "$migrated_revision" =~ ^[0-9a-f]{40}$ && "$migrations" =~ ^[0-9a-f]{32}$ && "$context" =~ ^[0-9a-f]{64}$ ]] ||
    die 'Cannot read the confirmed migration receipt.'
  git merge-base --is-ancestor "$migrated_revision" "$revision" &&
    git diff --quiet "$migrated_revision" "$revision" -- infra/beta/compose.yaml infra/relay/drizzle.config.ts infra/relay/migrations infra/relay/src/persistence/schema.ts &&
    [[ "$(runner_source_fingerprint "$migrated_revision")" == "$(runner_source_fingerprint "$revision")" ]] ||
    die 'Recovery requires the migrated commit or a descendant with the same Compose, migrations and runner inputs.'
  [[ "$(recovery_context)" == "$context" ]] && can_restore_beta_relay "$migrations" ||
    die 'The database, settings, or services changed since the confirmed migration. Inspect the rollout.'
  current=$(beta_compose ps --all --quiet relay)
  previous_image=
  if [[ -n "$current" ]]; then
    [[ "$current" =~ ^[a-f0-9]{64}$ ]] || die 'Expected a single beta relay during recovery.'
    image=$(sudo -n docker inspect --format '{{.Image}}' "$current")
    sudo -n grep -Fqx -- "$image" "$rollout_dir/attempted-state" || die 'Another relay image is active. Inspect the rollout.'
    previous_image=$(sudo -n docker inspect --format '{{.Config.Image}}' "$current")
    [[ "$(sudo -n docker image inspect --format '{{.Id}}' "$previous_image")" == "$image" ]] ||
      die 'The relay image tag changed since the interrupted rollout.'
  fi
  provisioned_hash=$(sudo -n sha256sum "$state_dir/provisioned.env" | cut -d ' ' -f 1)
  sudo -n grep -Fqx -- "$provisioned_hash" "$rollout_dir/attempted-state" &&
    { sudo -n cmp -s "$state_dir/runner.env" "$rollout_dir/runner.env" ||
      sudo -n cmp -s "$state_dir/runner.env" "$rollout_dir/new-runner.env"; } ||
    die 'The active rollout settings were edited. Inspect the rollout before replacing them.'
}

preflight_existing_beta() {
  local file
  config_digest=$(sha256sum < "$config_path")
  rollout_dir="$state_dir/.relay-update"
  [[ "$(sudo -n realpath -e "$state_dir")" == "$state_dir" && "$(sudo -n stat -c '%u:%a' "$state_dir")" == 0:700 ]] ||
    die 'Expected the private beta state directory.'
  for file in postgres.env relay.env provisioned.env runner.env tunnel.token; do
    [[ "$(sudo -n env LC_ALL=C stat -c '%u:%a:%h:%F' "$state_dir/$file")" == '0:600:1:regular file' ]] ||
      die "Expected a private root-owned $file."
  done
  postgres_id=$(running_beta_service postgres)
  tunnel_id=$(running_beta_service tunnel)
  compute_ids=$(verify_existing_compute)
  prior_linear_admission=${config[LINEAR_WORKFLOW_ADMISSION_ENABLED]:-false}
  if sudo -n test -e "$rollout_dir"; then
    [[ "$(sudo -n realpath -e "$rollout_dir")" == "$rollout_dir" && "$(sudo -n stat -c '%u:%a' "$rollout_dir")" == 0:700 ]] ||
      die 'Expected a private root-owned rollout journal.'
    recovering_beta=true
    check_recovery
    printf 'Resuming the existing beta rollout after its confirmed migration.\n'
    return
  fi
  previous_relay=$(beta_compose ps --status running --quiet relay)
  [[ "$previous_relay" =~ ^[0-9a-f]{64}$ ]] || die 'Expected one running beta relay.'
  # Rollback would recreate the old image with this Compose file.
  sudo -n docker exec "$previous_relay" cat /opt/launchpad/infra/beta/compose.yaml |
    cmp -s infra/beta/compose.yaml - || die 'The relay Compose file changed. Review the infrastructure change before rollout.'
  previous_image=$(sudo -n docker inspect --format '{{.Config.Image}}' "$previous_relay")
  previous_image_id=$(sudo -n docker inspect --format '{{.Image}}' "$previous_relay")
  [[ "$previous_image" =~ ^launchpad-beta-relay:(beta|[0-9a-f]{40})$ &&
     "$(sudo -n docker image inspect --format '{{.Id}}' "$previous_image")" == "$previous_image_id" ]] ||
    die 'The previous relay image cannot be identified for rollback.'
  [[ "$(relay_image=$previous_image running_beta_service relay)" == "$previous_relay" ]] || die 'The running relay changed.'
  check_existing_settings
  verify_public_beta_health "$old_deployment_id" || die 'The public route did not identify the running beta relay.'
  curl -q -fsS --noproxy 127.0.0.1 --max-time 8 http://127.0.0.1:3000/health >/dev/null
  curl -q -fsS --noproxy 127.0.0.1 --max-time 8 http://127.0.0.1:8611/ready |
    jq -e '.status == 200 and .readyConnections > 0' >/dev/null
  printf 'Verified existing beta services and guest firewall. Preparing the runner.\n'
}

build_existing_relay_image() {
  # Bind the build to the selected Git tree; a SHA-shaped local tag alone is insufficient.
  if [[ "$relay_image" == "$previous_image" ]]; then
    [[ "$(sudo -n docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$relay_image")" == "$revision" ]] ||
      die 'The active image already has the selected tag but its revision is unconfirmed.'
  else
    git archive --format=tar "$revision" |
      sudo -n docker build --label "org.opencontainers.image.revision=$revision" -t "$relay_image" -f infra/relay/Dockerfile -
  fi
  candidate_image_id=$(sudo -n docker image inspect --format '{{.Id}}' "$relay_image")
}

stage_existing_settings() {
  printf 'DEV_RELAY_DEPLOYMENT_ID=%s\nE2B_TEMPLATE_REF=%s\nE2B_TEMPLATE_BUILD_ID=%s\nE2B_WORKFLOW_MODEL_PROOF=%s\n' \
    "$deployment_id" "$template_ref" "$build_id" "$model_proof" |
    sudo -n python3 -c '
from pathlib import Path
import os, sys
os.umask(0o077)
stage = Path(sys.argv[1])
settings = dict(line.rstrip(b"\n").split(b"=", 1) for line in sys.stdin.buffer)
for name, keys in (("provisioned.env", (b"DEV_RELAY_DEPLOYMENT_ID",)),
                   ("runner.env", (b"E2B_TEMPLATE_REF", b"E2B_TEMPLATE_BUILD_ID", b"E2B_WORKFLOW_MODEL_PROOF"))):
    seen = set()
    with (stage / name).open("rb") as source, (stage / ("new-" + name)).open("xb") as output:
        for line in source:
            key = line.partition(b"=")[0]
            if key in keys:
                if key in seen:
                    sys.exit("Duplicate runner or deployment setting.")
                seen.add(key)
                line = key + b"=" + settings[key] + b"\n"
            output.write(line)
    if seen != set(keys):
        sys.exit("An existing runner or deployment setting is missing.")
' "$rollout_dir"
}

restore_existing_beta() {
  local file
  # The previous release is only known compatible with its original migration history.
  can_restore_beta_relay "$before_migrations" &&
    [[ "$(verify_existing_compute)" == "$compute_ids" && "$(running_beta_service postgres)" == "$postgres_id" &&
       "$(running_beta_service tunnel)" == "$tunnel_id" && "$(sudo -n docker image inspect --format '{{.Id}}' "$previous_image")" == "$previous_image_id" ]] || return 1
  for file in provisioned.env runner.env; do
    sudo -n cp -p -- "$rollout_dir/$file" "$rollout_dir/restore-$file" &&
      sudo -n mv -fT -- "$rollout_dir/restore-$file" "$state_dir/$file" || return 1
  done
  relay_image=$previous_image beta_compose up -d --no-deps --wait --wait-timeout 90 relay &&
    verify_public_beta_health "$old_deployment_id"
}

finish_existing_update() {
  local status=$?
  trap - EXIT
  if [[ "${recovering_beta:-false}" == true && "$status" != 0 ]]; then
    printf 'Launchpad beta: Recovery is incomplete. The confirmed migration and rollout files are retained for retry.\n' >&2
  elif [[ "$switch_started" == true ]] && ! restore_existing_beta; then
    printf 'Launchpad beta: Could not verify a compatible rollback. Inspect %s before recovery.\n' "$rollout_dir" >&2
    if sudo -n test -f "$rollout_dir/migration-complete"; then
      printf 'Retry --update-existing --revision with the same commit or a compatible relay fix.\n' >&2
    fi
    status=1
  else
    if [[ "$switch_started" == true ]]; then
      printf 'Launchpad beta: Restored the previous relay and verified its public deployment ID.\n' >&2
    fi
    sudo -n rm -f -- "$rollout_dir/"{,new-,apply-,restore-}{runner,provisioned}.env \
      "$rollout_dir/"{previous-image,migration-complete,attempted-state} || status=1
    sudo -n rmdir -- "$rollout_dir" || status=1
  fi
  kill "$sudo_refresh" 2>/dev/null || true
  exit "$status"
}

activate_staged_relay() {
  local prov_hash
  # Every attempt needs its own public health identity, even when retrying the same revision.
  sudo -n sed "s/^DEV_RELAY_DEPLOYMENT_ID=.*/DEV_RELAY_DEPLOYMENT_ID=$deployment_id/" "$rollout_dir/new-provisioned.env" |
    write_state_file '.relay-update/apply-provisioned.env'
  sudo -n cp -p -- "$rollout_dir/new-runner.env" "$rollout_dir/apply-runner.env"
  prov_hash=$(sudo -n sha256sum "$rollout_dir/apply-provisioned.env" | cut -d ' ' -f 1)
  printf '%s\n' "$candidate_image_id" "$prov_hash" | sudo -n tee -a "$rollout_dir/attempted-state" >/dev/null
  sudo -n mv -fT -- "$rollout_dir/apply-provisioned.env" "$state_dir/provisioned.env"
  sudo -n mv -fT -- "$rollout_dir/apply-runner.env" "$state_dir/runner.env"
  beta_compose up -d --no-deps --wait --wait-timeout 90 relay
}

switch_existing_beta() {
  local migrations_after context previous_hash setting
  [[ "$(sha256sum < "$config_path")" == "$config_digest" ]] || die 'The beta deployment input changed during the runner build.'
  [[ "$(git rev-parse HEAD)" == "$revision" && -z "$(git status --porcelain --untracked-files=normal)" ]] ||
    die 'The beta checkout changed during the runner build.'
  [[ "$(verify_existing_compute)" == "$compute_ids" && "$(running_beta_service postgres)" == "$postgres_id" &&
     "$(running_beta_service tunnel)" == "$tunnel_id" ]] ||
    die 'The existing beta stack changed during the runner build.'
  if [[ "${recovering_beta:-false}" == true ]]; then
    check_recovery
    for setting in "E2B_TEMPLATE_BUILD_ID=$build_id" "E2B_TEMPLATE_REF=$template_ref" "E2B_WORKFLOW_MODEL_PROOF=$model_proof"; do
      sudo -n grep -Fxq -- "$setting" "$rollout_dir/new-runner.env" ||
        die 'The verified runner no longer matches the staged rollout.'
    done
    switch_started=true
    trap finish_existing_update EXIT
    activate_staged_relay
    return
  fi
  [[ "$(relay_image=$previous_image running_beta_service relay)" == "$previous_relay" ]] ||
    die 'The existing beta relay changed during the runner build.'
  check_existing_settings
  before_migrations=$(relay_migration_fingerprint)
  [[ "$before_migrations" =~ ^[a-f0-9]{32}$ ]] || die 'Could not verify the current migration history.'
  switch_started=false
  sudo -n mkdir -m 0700 -- "$rollout_dir"
  trap finish_existing_update EXIT
  sudo -n cp -p -- "$state_dir/runner.env" "$state_dir/provisioned.env" "$rollout_dir/"
  printf 'image=%s\nimage_id=%s\nmigrations=%s\n' "$previous_image" "$previous_image_id" "$before_migrations" | write_state_file '.relay-update/previous-image'
  stage_existing_settings
  previous_hash=$(sudo -n sha256sum "$rollout_dir/provisioned.env" | cut -d ' ' -f 1)
  printf '%s\n' "$previous_image_id" "$previous_hash" | write_state_file '.relay-update/attempted-state'
  context=$(recovery_context)
  switch_started=true
  migrate_beta_relay "$database_url"
  migrations_after=$(relay_migration_fingerprint)
  [[ "$migrations_after" =~ ^[a-f0-9]{32}$ ]] || die 'Migration finished but its result could not be confirmed.'
  printf '%s %s %s\n' "$revision" "$migrations_after" "$context" | write_state_file '.relay-update/migration-complete'
  activate_staged_relay
}

confirm_existing_beta() {
  local selected actual_policy
  selected=$(running_beta_service relay)
  [[ "$(running_beta_service postgres)" == "$postgres_id" && "$(running_beta_service tunnel)" == "$tunnel_id" &&
     "$(verify_existing_compute)" == "$compute_ids" &&
     "$(sudo -n docker inspect --format '{{.Image}}' "$selected")" == "$candidate_image_id" &&
     "$(sudo -n docker exec "$selected" printenv E2B_TEMPLATE_BUILD_ID)" == "$build_id" ]] ||
    die 'The selected relay, runner, or existing service identities changed during rollout.'
  actual_policy=$(sudo -n docker exec "$selected" sh -ec 'printf "%s %s %s" "$E2B_MAX_RUNNING_VMS" "${RELAY_THREAD_VM_AUTO_PAUSE_ENABLED:-false}" "${LINEAR_WORKFLOW_ADMISSION_ENABLED:-false}"')
  [[ "$actual_policy" == "$max_running_vms $auto_pause_enabled $prior_linear_admission" ]] ||
    die 'VM capacity, auto-pause or Linear admission changed across the rollout.'
  switch_started=false
  printf 'Verified public beta revision %s, runner %s, VM slots %s, auto-pause %s.\n' \
    "$revision" "$build_id" "$max_running_vms" "$auto_pause_enabled"
}
