---
status: accepted
---

# Work items are durable, and follow-ups continue rather than restart

A [job](../internals/glossary.md#job) is not the top-level unit of product work. A **work item**
is: the durable thing an organization wants implemented, owning a sequence of jobs. A follow-up
request — "also change X" — **continues** the existing thread rather than starting a fresh job.
On a repository's board the work item is a card, and the card's VM holds its threads
([ADR-0024](./0024-boards-move-linear-issues-through-stages.md)).

## Triggers

Three shapes, and they are not variations of one thing:

| trigger                           | shape                 | requires                                                                    |
| --------------------------------- | --------------------- | --------------------------------------------------------------------------- |
| an issue matches a board's intake | external state change | an [integration](../internals/glossary.md#integration) and inbound webhooks |
| a card enters a stage with steps  | route or move         | a card, from intake                                                         |
| a follow-up on the card's work    | continuation          | knowing what was already implemented                                        |

Only intake creates work items: cards come only from Linear, and there is no manual Run. A card
enters a stage when an agent routes it there or a person moves it, and a stage with steps starts
one job for that visit.

Each board's intake selects its own Linear team, intake status and optional issue labels; workflows
no longer have triggers of their own. This makes routing explicit when several repositories use the
same automation connection; sharing a connection does not make every event start work in every
repository. Matching is independent for each board: an issue matching the intake of several
repositories becomes a card on each, without priorities or a first-match rule.

An issue has at most one card on a board. Repeated or late events for the same issue never create a
second card, and no event starts, restarts or continues a job by itself. Returning the issue to the
intake status with its labels reopens the same card in the landing stage, with its history.

Later status changes in Linear do not move a card; stages belong to Launchpad. Completing or
canceling the issue, moving it to another team or removing a required label closes the card and
cancels any job running for it. Current source access is still required for a new handoff.

Turning intake on adds cards for issues that already match it; delayed events from before it was
turned on cannot create cards.

Intake does not require issue write-back. Launchpad only moves the issue to In Progress when an
agent first starts on its card; automatic issue comments remain deferred.

The third is why work items must be durable: "an issue that was implemented" is only meaningful
if something outlived the job that implemented it.

## Reference and snapshot

A work item referencing an external issue stores **both** the external id and a **snapshot of the
instruction text taken at dispatch**. The reference is what write-back needs — moving a column,
posting a pull-request link. The snapshot is what correctness needs: without it, editing the issue
mid-job silently changes what a running agent was told, and there is no way to reconstruct the
actual instruction afterwards. Same replayability requirement as
[ADR-0004](./0004-thread-portability-is-deferred-not-designed-away.md).

An event’s routing facts and a job’s issue snapshot are distinct: matching uses the facts at the
event, while the instructions use a read before handoff. The snapshot is frozen when the relay
persists the offer, before its network delivery. A timeout cannot justify changing those instructions
or their target: a delayed request could still start the old offer. Source withdrawal blocks a new
handoff but does not revoke an offer already saved; cancellation is the explicit stop control.

## Continuation

A follow-up reuses the card's VM with its workspace, branch and pull request, and continues the
card's conversation from the card until the card closes. The alternative — a new job each time —
pays for a fresh clone and a cold re-reading of the codebase on every round of review feedback, and
discards reasoning the agent already did.

**The card's VM, not an executor, holds the work item.** It pauses whenever nothing runs on it and
keeps its disk while the card stays open, until a person resets the card. A lost VM is rebuilt
from its latest [VM backup](./0018-thread-vm-restoration-preserves-the-disk.md) where one exists,
and otherwise from the card's base commit with its latest saved result applied, so continuation no
longer depends on one machine staying available.

Forking a work item's thread is wanted and deferred. A person can reset a board card to start it
clean ([ADR-0024](./0024-boards-move-linear-issues-through-stages.md)).

## Consequences

- **Continuation lasts while the card is open.** The card's VM is deleted after confirmed cleanup
  when the card closes or is reset, and a long-lived card drifts from the base branch like any
  branch. Its conversations and saved results stay readable after the VM is gone. A reopened card
  rebuilds its VM and continues the same work item.
- **Automation connections are reusable, with explicit repository authorization.** Connect an
  external workspace or site once for automation, then allow selected repositories to use it.
  This avoids repeated setup for repositories sharing an issue tracker without silently sharing
  personal connections through organization membership. Provider authorization can still depend
  on the connecting person's permissions; repository authorization does not remove that dependency.
  Credentials remain on the relay. Personal prompt access and owner-only write approval keep their
  existing authorization model.
- Work items give the "box you drop a task definition into" a home, and give the app a unit to
  show progress against that survives more than one run.
