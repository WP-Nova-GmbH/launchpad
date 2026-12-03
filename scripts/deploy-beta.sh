#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077

die() {
  printf 'Launchpad beta: %s\n' "$*" >&2
  exit 1
}

usage() {
  printf 'Usage: %s [--env-file PATH]\n' "$0"
  printf '       %s --update-existing --revision FULL_COMMIT_SHA\n' "$0"
  printf 'Default config: ~/.config/launchpad-beta/beta.env\n'
}

config_path="${XDG_CONFIG_HOME:-$HOME/.config}/launchpad-beta/beta.env"
existing_revision=
case "${1:-}" in
  --update-existing)
    [[ $# == 3 && $2 == --revision && $3 =~ ^[0-9a-f]{40}$ ]] || die 'Supply --update-existing --revision followed by a full commit SHA.'
    existing_revision=$3
    ;;
  -h|--help) usage; exit 0 ;;
  --env-file) [[ $# == 2 ]] || die 'Supply one config file after --env-file.'; config_path=$2 ;;
  "") [[ $# == 0 ]] || die 'Expected --env-file PATH.' ;;
  *) usage >&2; exit 1 ;;
esac
[[ "$config_path" == /* ]] || config_path="$PWD/$config_path"
[[ "$(uname -s)" == Linux && "$(uname -m)" == x86_64 && $EUID != 0 ]] ||
  die 'Run on the AMD64 Linux host as its deployment user with sudo access.'
if [[ -n "$existing_revision" ]]; then
  [[ "$(hostname -s)" == wp-worker01 ]] || die 'Run the existing-beta update on wp-worker01.'
  cd "$HOME/launchpad-beta" || die 'The existing beta checkout is missing.'
else
  cd "$(dirname "${BASH_SOURCE[0]}")/.."
fi
repo_root=$(pwd -P)
[[ "$(git rev-parse --show-toplevel)" == "$repo_root" ]] || die 'Expected the beta checkout root.'

sudo -v
lock_file=$(sudo -n sh -ec '
  cd /run
  install -d -m 0755 launchpad-beta
  touch launchpad-beta/deploy.lock
  chmod 0644 launchpad-beta/deploy.lock
  realpath -e launchpad-beta/deploy.lock
')
exec 9<"$lock_file"
command -v flock >/dev/null || die 'Install flock on the beta host, then rerun.'
flock -n 9 || die 'A beta deployment is in progress.'

working_changes=$(git status --porcelain --untracked-files=normal)
[[ -z "$working_changes" ]] || die 'Deploy from a clean beta checkout.'
revision=$(git rev-parse HEAD)
if [[ -n "$existing_revision" && "$revision" != "$existing_revision" ]]; then
  if ! git cat-file -e "$existing_revision^{commit}" 2>/dev/null; then
    git fetch --no-tags origin "$existing_revision" ||
      die 'Fetch the requested commit from the Launchpad origin or a verified bundle and retry.'
  fi
  [[ "$(git rev-parse "$existing_revision^{commit}")" == "$existing_revision" ]] &&
    git merge-base --is-ancestor HEAD "$existing_revision" ||
    die 'The requested commit must be a fast-forward of the beta checkout.'
  git cat-file -e "$existing_revision:infra/beta/deploy-release.sh" ||
    die 'The requested release lacks the locked deployment entry point.'
  git merge --ff-only "$existing_revision"
  revision=$(git rev-parse HEAD)
  [[ "$revision" == "$existing_revision" ]] || die 'The beta checkout did not reach the requested commit.'
  working_changes=$(git status --porcelain --untracked-files=normal)
  [[ -z "$working_changes" ]] || die 'The beta checkout changed during fast-forward.'
fi

# Load the implementation from the selected commit only after checkout. The lock
# remains held while the runner is packaged and until the relay switch finishes.
source infra/beta/deploy-release.sh
