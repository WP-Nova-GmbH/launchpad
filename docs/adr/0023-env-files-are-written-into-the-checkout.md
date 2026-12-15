---
status: accepted
---

# Env files are written into the checkout, not the process environment

A repository keeps its workflow values as env files: dotenv files, each tied to one path in the
repository, such as `apps/web/.env` and `apps/api/.env`. Every workflow VM run writes all of the
repository's env files at their paths before setup and adds nothing to the setup or agent process
environment. This replaces a single flat list injected into the process environment. Monorepos
keep different values under the same name per app, such as one `DATABASE_URL` for the web app and
another for the API, and one process environment cannot hold both. The apps' own tooling already
loads these files from their directories.

A merged process environment was rejected because conflicting names have no right answer. Keeping
a second, process-environment set for tools that read credentials such as `NPM_TOKEN` from their
environment was also rejected: two delivery paths for the same values is more to explain than a
setup script that loads the file it needs.

Each run adds its env file paths to the ignore rules it captures at start, so env files never
enter checkpoints, diffs, reviews or published results. If the repository already has something at
an env file's path or where one of its folders would go, the run keeps the repository's version,
skips that env file and reports a warning: writing over a committed file would turn the values
into a visible change, and writing through a symlink could land outside the checkout. A run keeps
the env files it started with.

Secret values now sit in the checkout on the VM disk, including its saved disks and snapshots
([ADR-0018](./0018-thread-vm-restoration-preserves-the-disk.md)), for as long as those are
retained. Output masking and review checks still apply to them. Because nothing reaches the process
environment, env file names no longer need to avoid variables the VM runtime relies on.
