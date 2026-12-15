---
status: accepted
---

# Boards move Linear issues through stages, one VM per card

A repository's board replaces its separate workflows, event triggers and runs list. Each
repository has at most one board. A Linear issue that matches the board's intake becomes a card, the card moves through stages the
repository defines, and a stage with steps runs them when a card enters. The card is the durable
[work item](./0011-work-items-are-durable-and-follow-ups-continue.md) made concrete: it owns the
issue's VM, branch and pull request until the issue closes.

## Stages belong to Launchpad, not Linear

Linear statuses are few and shared by a whole team, while a repository's stages are many and
change often. Mirroring stages as statuses would need a mapping that breaks on every stage edit
and would collapse several stages into one status, so a status change could not say which stage
was meant. Linear therefore only feeds and closes cards:

- An issue matching the intake's team, status and labels creates one card in the intake's
  landing stage. Repeated or late events for the same issue never create a second card.
- Marking the issue Done or Canceled, or removing a required label, closes the card and cancels
  any job running for it. Returning the issue to the intake status with its labels reopens the
  same card in the landing stage, with its history.
- Launchpad writes one thing back: the issue moves to In Progress the first time an agent starts
  on the card, and again the first time after the card reopens. Later manual moves in Linear win, as in
  [ADR-0022](./0022-workflow-automation-connections-are-organization-managed.md). Stage names
  never reach Linear.

## A stage owns its steps

A stage either owns an ordered set of the existing step kinds (Agent, Conversation, Review,
Input, Push branch, Open PR) or has none and holds cards until a person moves them. A card
entering a stage with steps starts a job immediately; the workflow VM allowance is the only limit,
and cards beyond it wait in arrival order.

Attaching shared repository workflows to stages was rejected. Each workflow's own trigger,
execution target and copies would keep interacting with the board, and every rule about what
attachment switches off would need explaining. A stage-owned definition has one owner. Copying a board to
another repository copies its stages, steps and routes as independent copies, with intake off;
cards, history and env files stay behind. Underneath, each stage keeps a private workflow record, so a
job remains one execution of a stage's steps for one card and the dispatcher and runner keep
their model.

The board removes the Workflows catalog, per-workflow triggers, manual Run and Machine-targeted
workflows. Cards come only from Linear. Machine workflows have no place because every stage of a
card runs on the card's VM.

Repository maintainers and organization admins edit a board. Anyone with repository access can
move its cards, and checkpoints keep their existing role requirements.

## Agents choose among declared routes

Each stage with steps declares the stages a card may go to next and one default route. Its final
Agent ends with a structured choice of one allowed stage and a reason, alongside the stage's
handoff note. No choice takes the default route. A stage that is not allowed, or was removed while
the job ran, stops the card for a person to decide. A person approving a Review may also pick any
allowed route, with the default preselected. People can move a card to any stage; moving one with
a running job or a waiting checkpoint cancels that job after confirmation, and cancelling a job
leaves the card stopped where it is.

The closed list follows [ADR-0009](./0009-workflow-steps-have-kinds-and-agents-never-push.md): an
agent picks among destinations a maintainer declared and never invents one, so a wrong choice is
always a declared, visible path. Stage order only sets the board's layout.

An agent that would send a card back into a stage it has already been sent back to three times
stops the card as Needs attention instead. Without that limit, two agent stages that disagree,
such as Implement and Review, can loop on the organization's VM allowance with nobody watching.

## Stages hand over notes, not conversations

Every stage job starts a fresh conversation with the issue snapshot taken when that stage starts,
the latest handoff note from each earlier stage, and the card's workspace. A reviewing agent should
not grade a conversation it was part of, stages may use different models, and a stage entered
again starts clean instead of inheriting a long history. Inside one stage, the thread and rework
rules of ADR-0009 still apply. Only the latest note per stage is passed on, which bounds the prompt
and keeps superseded findings out.

## One VM per card

A card's VM is created when its first stage with steps starts and runs every later stage's
conversation in turn. It pauses whenever nothing runs on it, including while the card waits in a
holding stage, waits for a person or is stopped, so it does not count against the allowance. It is
deleted after confirmed cleanup when the card closes. The card's base commit is fixed when its VM
is created.

A person can reset an open card to start it over, for example after its stages' workflows
changed. The card returns to the landing stage, its old VM is deleted once its jobs have settled,
and its next stage creates a VM from the current base branch without the earlier result. Notes and
agent send-backs from before the reset no longer count. The card keeps its history, branch and
pull request; the next push commits the new workspace on top of the branch.

Setup, not the agent, dominates a stage's start: cloning, installing dependencies and building.
A VM per stage would repeat that work and would need code handed over between stages, either by
pushing every stage's result or by carrying saved results between VMs. Keeping the workspace makes
both unnecessary, and nothing reaches GitHub until a Push branch step runs.

The card, not the job, owns its branch and pull request. A Push branch or Open PR step in a later
stage updates the same branch and pull request, and publishing receipts bind to the card so a
retry in any stage cannot create a second pull request. A lost VM is rebuilt from its latest VM
backup ([ADR-0018](./0018-thread-vm-restoration-preserves-the-disk.md)) where one exists, and
otherwise from the base commit with the card's latest saved result applied. A card's
conversations are shared threads of the repository
([ADR-0020](./0020-thread-visibility-is-independent-of-vm-placement.md)).

The card's VM replaces the workflow VM follow-up window and Continue in VM: its conversations can
be continued from the card until the card closes. In return, a paused card VM keeps its disk for
as long as the card stays open, and a long-lived card drifts from the base branch like any branch.

## Migration

Each repository with VM workflows gets a generated board: a Todo holding stage as the landing
stage, one stage per existing VM workflow with that workflow's steps in catalog order, each routing
by default to the next, and a Done holding stage. Machine workflows are not carried over. Intake
starts off until a maintainer reviews it.

Classic VM jobs admitted before the cutover finish normally under the definition they started
with. Classic Machine jobs still queued or running are ended once by the relay, with a detail
telling people to run the work from the repository's board. Every new job is a board job on its
card's VM. Earlier runs stay readable to anyone with repository access from the board itself.
The board replaces the old views outright; both are not offered side by side.

## Consequences

- The passages this replaces were rewritten when the board shipped: execution targets and
  Machine-targeted jobs in [ADR-0005](./0005-relay-owns-jobs-environments-own-threads.md),
  publishing bound to a job in ADR-0009, per-workflow triggers, per-event jobs and
  executor-pinned continuation in ADR-0011, the follow-up window in ADR-0018, and trigger
  configuration and milestone status updates in ADR-0022.
- The relay owns boards, cards, routes and handoff notes, as it owns jobs; environments still own
  everything inside a thread.
- Workflow agents need a structured route choice and handoff note in their final message, parsed
  like Conversation questions.
- Clients show the board in place of a repository's Workflows page. The Workflow runs list lists
  cards that need a person or have stopped, and mobile shows that list.
