# Launchpad Control Plane

Language for organization-governed work and managed compute in Launchpad.

## Client access

**Pairing code**:
A one-time invitation shared to authorize a client to access an environment. It grants client
access, not a verified person's identity.
_Avoid_: User login

**Client label**:
A human-readable, environment-specific name for a paired client, such as "Bob's iPad".
It distinguishes clients but does not verify the person using one.
_Avoid_: User name, verified identity

## Collaboration

**Repository access**:
A person's current permission to use a repository's projects and shared threads in Launchpad.
It is separate from access to the machine that hosts them.

**Environment access**:
A person's authorization to use an environment and the capabilities it permits. Repository
access and moving a thread into that environment do not grant this authorization.

**Shared thread**:
A repository's organization-owned conversation and work history, regardless of who started it
or where it runs. Reading and operating it require repository access and the corresponding
permissions in its current environment.

**Private thread**:
A person's conversation and work history that only that person can access through Launchpad.
Its private status is independent of whether it runs locally or in a thread VM.

**Thread visibility**:
Whether a thread is private or shared. Changing its execution environment does not itself
change this classification.

**Shared thread queue**:
A shared thread's ordered collection of accepted work, including prompts and environment moves,
visible to everyone with access to the thread.
_Avoid_: Shared draft; shared prompt queue when the collection also contains environment moves

**Accepted prompt**:
A prompt the environment has durably taken responsibility for as shared work, whether or not
workspace preparation or delivery to the agent has begun.

**Paused thread queue**:
A shared thread queue whose entries are retained but whose automatic processing is suspended until
someone explicitly resumes it.

**Steering**:
An explicit request to deliver a queued prompt to the agent during its current turn, so it can
influence work already underway.

**Prompt author**:
The person who originally submitted a prompt, shown as "Submitted by". Editing or steering that
prompt does not change its original author.

**Prompt editor**:
The person who most recently changed a queued prompt's content, shown as "Edited by" alongside
its original submitter. Both remain attributed after the prompt reaches the agent.

## Boards

**Board**:
A repository's stages and the cards moving through them. Its intake and stages take the place of
the repository's separate workflows, triggers and runs list.
_Avoid_: Pipeline, kanban

**Stage**:
A named place on a board with a description of when cards belong there and, optionally, steps
that run whenever a card enters it.
_Avoid_: Column, status

**Holding stage**:
A stage without steps, where cards wait until a person moves them.

**Card**:
A board's record of one Linear issue's work, from intake until the issue closes. It owns one card
VM, branch and pull request across all of its stages.
_Avoid_: Ticket, task

**Intake**:
A board's rule for which Linear issues become cards, by team, status and labels, and the stage
where they land.
_Avoid_: Trigger

**Stage visit**:
One stay of a card in a stage, including the job that ran there and how the card left. A card can
visit the same stage more than once.

**Route**:
A stage a card may go to next, declared by the stage it is leaving. Agents choose only among
routes; people can move a card to any stage.

**Default route**:
The route a card takes when the agent names none, and the one preselected when a person approves
a Review.

**Handoff note**:
A stage's account of what it did or found, given to later stages together with the issue. Only
the latest note from each stage is passed on.

**Needs attention**:
A card stopped where it is because an agent would send it back into a stage it has already been
sent back to three times. A person decides where it goes next.

**Card VM**:
The managed VM that runs every stage of one card, from its first stage with steps until the card
closes. It pauses whenever nothing runs on it.
_Avoid_: Thread VM, which belongs to a single thread

## Workflows

**Workflow**:
A repository-owned, named, ordered set of steps describing how work is carried out and
reviewed.

**Skill mention**:
A named reference to an organization skill in an Agent step's instructions, a reviewer's
request for changes, or a chat message in a thread VM. On either a Machine or a VM, a workflow
Agent pass requires every skill it mentions and uses the versions current when the pass starts.

**Workflow copy**:
An independent workflow created from another workflow. Later edits to the source workflow
do not change its copies.

**Job**:
A single execution of a repository workflow under the definition used at its start.

**Job handoff**:
An offer of a job to its selected execution environment, awaiting confirmation of acceptance.
An uncertain handoff may still have started work.

**Job completion**:
A job's successful end, after its configured steps have finished and its setup work has stopped.

**Setup work**:
A workspace preparation's programs and background previews, retained as part of that preparation
after the initial setup command finishes. Docker-managed containers and system services have
a separate lifecycle.

**Event trigger**:
A repository workflow's rule selecting external events using issue details at the time of the
event. Later issue changes do not change which occurrences created existing jobs.

**Trigger occurrence**:
A distinct external event that matches a workflow's event trigger. Several occurrences may
refer to the same issue.

**Workflow execution environment**:
The actual environment running a particular workflow job, including a thread VM allocated for it.

**Workflow execution target**:
A workflow's configured choice of where jobs run, such as an enrolled organization environment or
a dedicated thread VM. It is separate from the environment allocated to a particular job.

**Env file**:
A dotenv file a repository keeps in the organization for one path in its checkout, such as
`apps/web/.env`, managed by repository maintainers and organization admins. A workflow VM run
writes each env file at its path and keeps the contents it started with. GitHub repository
authorization and the Codex account are separate.
_Avoid_: Workflow environment, repository workflow configuration

**Env secret**:
A key in an env file whose value can be replaced but never viewed once saved, and which run output
hides when it is long enough to tell apart from ordinary text. Other keys in the same file stay
readable.
_Avoid_: Secret file

**Secret-bearing workflow run**:
A workflow VM run whose starting env files include at least one env secret.

**Workflow zone**:
A visual grouping derived from a workflow's steps that distinguishes automatic work from
each checkpoint requiring human intervention. Steps determine what happens; zones show it.

**Human checkpoint**:
A workflow step that pauses the work until a person responds, either by reviewing a result
or supplying required input.

**Checkpoint responder**:
A person eligible to answer a human checkpoint under that checkpoint's repository role
requirement.

**Review checkpoint**:
A human checkpoint for approving prepared work or requesting changes to it.

**Workflow result**:
A job's preserved file changes from an Agent turn, including partial work captured after failure
or cancellation. It belongs to the thread's work history, distinct from a recoverable VM disk.

**Input checkpoint**:
A human checkpoint with a question defined in the workflow. The answer supplies context for later steps.

**Rework**:
A revision of prepared work in response to review feedback, carried out by its designated
earlier Agent step and requiring a fresh review. Skills requested in that feedback supplement
the step's own skills for that revision only.

## Issue trackers

**Integration application**:
Launchpad's registered identity with an external service, through which users authorize personal
connections or administrators authorize organization automation.
_Avoid_: Organization connection

**Issue-tracker connection**:
One Launchpad user's authorization to access a workspace or site in an external issue tracker.
Several users may connect to the same workspace or site without sharing their authorization.
_Avoid_: Organization connection, shared company account

**Automation connection**:
An organization-managed authorization to use an external workspace or site for repository workflow
events and issue context. Organization admins manage connection, reconnection, disconnection and
explicit repository access; the allowed repositories' maintainers configure workflow triggers.

**Write approver**:
The owner of the personal issue-tracker connection used for a proposed change.
In a shared thread, another participant cannot approve a change through that connection.

**Linear workspace**:
The space in Linear that contains a company's teams and issues. It is distinct from a Launchpad
organization and from a project's filesystem workspace.
_Avoid_: Workspace when referring to Linear without qualification

**Linear team**:
A group within a Linear workspace that owns issues and their workflow. It is distinct from a
Launchpad organization or repository.
_Avoid_: Team when referring to Linear without qualification

**Ready for Review**:
The Linear status for work ready for human review. For a workflow, it starts at the Review
checkpoint in Launchpad and carries through to review of the pull request.

**Linear automation installation**:
Launchpad's app identity installed in a Linear workspace for organization-managed workflow automation.
It uses the access granted to the app rather than the installing administrator's personal Linear access.

**Jira automation authorization**:
An organization's workflow access to a Jira Cloud site, authorized through a Jira account.
Its access remains bounded by that account's Jira permissions even though organization admins manage the connection.

**Issue context**:
The details, comment discussion, and embedded images from an external issue used to inform work
in a Launchpad thread. It is distinct from a Launchpad work item.
_Avoid_: Imported work item, synced issue

**Issue snapshot**:
The issue details preserved for a particular job at handoff. Later changes to the external
issue do not change that job’s instructions.

## Managed compute

**Managed compute entitlement**:
A relay-owned organization flag that permits the organization to use managed compute. It is
disabled by default and may be changed directly in the relay database during the pilot.
_Avoid_: Enabled organization, machine flag

**Thread VM**:
A managed virtual machine dedicated to one private or shared thread, accessible according to
that thread's visibility and environment permissions.
_Avoid_: Project VM

**VM mode**:
The execution choice in which a thread uses its own thread VM. It is separate from the thread's
provider permission mode and does not by itself mean the thread is shared.
_Avoid_: Remote mode, sandbox permission mode

**VM allocation owner**:
The person or organization whose VM allowance includes a particular thread VM. Allocation ownership
is separate from ownership or visibility of the thread and from the agent account used for that work.
_Avoid_: Thread owner, billing account

**Workflow VM allowance**:
An organization's separate limit on workflow VMs that are starting or running, for both manual
and event-triggered jobs. Paused or saved VMs do not consume it; it is independent of personal VM
allowances and the selected Codex account's usage allowance.

**Workflow VM follow-up window**:
At least ten idle minutes given to an already-running VM after its workflow releases the workspace,
keeping it warm for follow-up work. New work resets idleness; reclaiming capacity waits for that window to end.

**Environment move**:
A transfer of a thread's active execution location and working state from one environment to
another, preserving the identity of the conversation.
_Avoid_: Copy thread, switch account

**Thread VM restore**:
Recreation of a deleted thread VM from its saved disk state, including installed tools and local
data. It is distinct from moving the thread's work into another existing environment.

**VM snapshot**:
A point-in-time capture of a thread VM's state used as a candidate recovery point. Capturing it
does not establish that the thread VM can be safely restored.

**VM backup**:
A retained, verified recovery point for a thread VM's workspace, installed tools, and local data.
Conversation history and attachments have their own thread-lifetime retention.

**VM reset**:
Recreation of a thread's VM and workspace from the Git commit uploaded during its local move while preserving its
conversation, including the agent's resumable conversation state. The user-facing action is "Reset VM".
_Avoid_: Restart VM, restore VM, start fresh
