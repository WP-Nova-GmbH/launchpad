# Organizations

An organization is the unit Launchpad Connect governs: who your teammates are, which repositories the
organization owns, and who may work in each one. You can find it under **Settings → Organization**
once you are signed in to Launchpad Connect.

You always belong to exactly one organization. If nobody has invited you into theirs, one is created
for you the first time you open the page, with you as its admin.

## Roles

Your standing in the organization is either **member** or **admin**. Admins manage people,
invitations, and the repository list. Members can see who else is in the organization.

Repositories carry a second, narrower role. A **maintainer** configures a repository — its keys and
who can reach it. A **developer** works in it. Having no role on a repository means having no access
to it, and it will not appear in your list at all.

Two rules exist so an organization cannot lock itself out: you cannot change your own role, and the
last admin cannot be removed.

## Inviting people

Admins can invite someone by email address and choose the role they will join with. That is the
whole job: the invited person installs Launchpad, signs in to Launchpad Connect with that email
address, and lands in your organization the first time they open it. Nothing to paste.

Launchpad does not send an email yet, so tell them yourself that the invitation is waiting. The
invitation expires after a week, works once, and only takes effect for an account signed in with the
address you invited. Inviting the same address again replaces the earlier invitation, and you can
revoke a pending one at any time.

Joining an organization means leaving the one you are in, so it happens automatically only while
the organization being left is empty — a fresh sign-up, in other words. Someone who already
registered repositories or invited people into an organization of their own keeps it. For them,
the invitation also comes with a **token** you can send; pasting it into **Settings → Organization →
Join another organization** performs the same move once their organization is emptied.

## GitHub

Connecting GitHub gives the whole organization — its members and its executors — access to your
repositories without anyone holding a GitHub token. It is one click, once, in **Settings →
Organization**: press **Connect GitHub**, install the Launchpad app on your GitHub organization
(or on just the repositories you choose), and switch back — the connection appears with the
repositories it can see. If you installed the app from GitHub directly instead, the GitHub section
lists the app's installations and you pick your organization's.

From then on, executors clone, push, and open pull requests with the organization's connection.
Work they do is authored by the App, and reaches exactly the repositories you installed it on.
**Disconnect** forgets the installation; uninstalling the App on GitHub revokes access outright.

## Issue trackers

Jira and Linear connections belong to individual users. See [Personal issue trackers](composer.md#personal-issue-trackers) for setup and access in shared chats.

## Provider accounts

Your organization machines need to be signed in to Codex, Claude, Cursor, or OpenCode to do anything, and
nobody should have to sign in on a machine. So you sign in **once**, on your own device, and share
that sign-in with the organization: under **Settings → Organization → Machine provider accounts**, press
**Share this device's sign-in** next to a provider. Launchpad copies the provider's session from
this device to the organization, and every executor picks it up within a few minutes, including
executors you add later. Sign in on this device first if you have not (**Settings → Providers**).

If you bill a provider through an API key instead, press **Use a key** and paste it; Cursor's
agent only works this way. Each provider holds one account for the organization at a time —
sharing again replaces it, and **Remove** takes it away from every executor on their next check.
Sharing a sign-in shares its usage and billing; use a key or a separate account when they should
not be shared.

Providers refresh their own sessions over time. If executors ever fall out of sign-in for a
provider, share it again from a signed-in device.

Private VMs have a separate [Codex for VMs](#codex-for-vms) connection.

## Codex for VMs

For a private or self-hosted Launchpad organization, an admin can connect a dedicated ChatGPT
account once in **Settings → Organization → Codex for VMs**. Several VMs can use it at the same
time and share that account's ChatGPT plan allowance. **Manage usage** opens
[ChatGPT usage settings](https://chatgpt.com/settings/usage); sign in there with the connected account.

Connect, reconnect or replace the account from Launchpad desktop, or a local web client whose
browser and Launchpad server run on the same computer. A remote browser, SSH connection or mobile
client cannot receive this sign-in callback. Those clients can still use the account after it is connected.

During VM preparation, choose **Organization Codex** to use the connected account without signing
in inside that VM. Choose **Personal sign-in** to use a separate Codex login in the VM instead.
Launchpad remembers the choice for that chat's next move from a local machine to a new VM.
When a previously moved chat is back on your machine, use **Run on → Codex account…** to change or
clear that choice. Personal mode still requires Codex sign-in when the new VM has no
login. Reset and restore keep the source VM's account choice.
The current VM's account can be changed while preparation is pending; active and paused VMs show
their current source without changing it or starting the VM. Organization Codex offers a smaller model list;
choose a supported model on the source thread before moving it. If preparation reports an
unsupported model, cancel the move and change the source thread's model before trying again.
The conversation is kept. Organization Codex doesn't run subagents; use **Personal sign-in** for
chats that need them.
Project setup runs once per preparation. If cleanup cannot be confirmed, preparation stays
blocked; use the available VM cancellation or recovery controls.

An admin uses **Reconnect with ChatGPT** for the same account when its session expires or needs
attention. This restores access for VMs already using that connection. **Replace account…** is
for a different account: existing VM selections remain tied to the previous account. Select the
replacement during VM preparation; for an active VM, move the thread back to a machine and prepare
a new VM with the replacement selected.

**Disconnect…** blocks new Codex work through this connection and tries to revoke the session.
It does not stop VMs or cancel work already in progress, and previously issued access may remain
valid for a while. If revocation cannot be confirmed, review Launchpad's connection in ChatGPT
Settings. Changing this connection does not remove personal VM sign-ins or the provider accounts
shared with organization machines.

## Skills

A skill is a folder with a `SKILL.md` inside that teaches an agent how to do one thing well — how
you review, how you release, what a good commit looks like here. Skills you upload under
**Settings → Organization → Skills** reach every executor of this organization, for Codex,
Claude, Cursor, and OpenCode alike, and agents there use them exactly as they would a skill
installed by hand. Executors you add later get them too.

Press **Upload a skill folder** and pick the folder. Launchpad reads the `SKILL.md` and every text
file beside it (up to 64 files and 1 MiB; images and other binaries are left out). The skill's name
is the `name` in the `SKILL.md` frontmatter, or the folder's name when there is none — lowercase
letters, digits, and hyphens. If your skill is that one file, **Upload a SKILL.md only** does the
same. Uploading a skill whose name already exists replaces it, and the trash can takes it away from
every executor on their next check, within a few minutes.

Type `/` in a workflow Agent's instructions, in **Request changes**, or in private VM chat and
choose an organization skill. Workflow selections work with Codex on VMs and with Codex or Claude
on enrolled machines. For example, pick your team's `review` skill when requesting changes. The
Agent revising that step gets the skill and its helper files. Other steps keep their own selections.
Each new Agent pass loads the latest copy. If someone has removed a required skill, restore it
under the same name and retry from the run details.

Skills that belong to one repository still belong in that repository (`.claude/skills` or
`.agents/skills` in the checkout); organization skills are for what applies everywhere. Your own
devices keep their own skills — nothing here changes what is installed on your laptop.

## Repositories

A repository is recognised by the git remote of a checkout, reduced to `host/owner/repo`. Every
checkout of the same repository, on any machine, resolves to the same entry.

One repository can answer to several of these keys, which is how mirrors and forks stay a single
repository instead of turning into three. Add the extra key to the repository and any checkout using
that remote is recognised. A repository always keeps at least one key.

Admins see every repository in the organization. Everyone else sees the ones they have a role on.

### What registering does, and what it does not

Registering a repository records it. It does not put code anywhere.

A **repository** is the organization's record of a codebase — its addresses, and who may work in
it. A **project** is one checkout of that repository on one machine, with files on a disk. They are
different things, and registering the first does not create the second.

So a newly registered repository appears under Settings → Organization, on Start, and in Add
Project's **Organization repositories** list. It will not show up in Connections, which lists
machines you can reach, or turn into a project by itself. Choosing it in Add Project still needs a
connected target machine on which to create the checkout.

What registering buys you: any checkout of that repository, on any machine, is recognised as the
same repository; you decide who may work in it; and work the organization runs on your behalf is
allowed only for people with a role on it.

### Checkouts that are not registered

If you have a project open whose repository nobody has registered, admins see it listed with a
**Register** button and the key already filled in. Nothing stops you working in an unregistered
checkout — a repository the organization has not registered is simply not governed by it.

What the organization does govern is work it runs for you: starting a job against a repository that
_is_ registered requires a role on that repository.

## Workflow sources

An organization admin opens **Settings → Organization → Workflow sources**, then uses
**Connect Linear workspace** to install the app in Linear. Use **Allow repository** to make the
connection available to a repository. This workflow connection is separate from the personal
issue-tracker connection in the composer.

Repository maintainers choose an allowed connection in **Trigger settings**. The **Workflow
sources** button in the repository workflow view shows access and lets maintainers withdraw it.
An organization admin must grant access again after withdrawal.

An organization admin can reconnect the same Linear workspace and keep the repository grants.
Disconnect removes Launchpad's authorization and blocks new starts. Work already Starting or
running can continue. Use **Cancel run** to stop it. If the relay needs configuration, ask the
relay operator to check it.

Manage Linear connections and triggers in the web or desktop app. Mobile shows source health.

## Repository workflows

Maintainers and admins can create workflows from **Workflows** in the sidebar or command palette.
Choose a repository. **Settings → Organization → Repositories → Manage workflows** opens the
same view. For a Machine workflow, choose an enrolled organization machine and a project for
that repository. You can also create and save a VM workflow without an enrolled machine or a
Codex connection. VM workflows use the repository's default branch unless you enter a base
branch override, and use the organization's Codex connection when execution is available.
With VM workflow execution enabled, you can run a VM workflow manually or trigger it from Linear.
Connect the organization's Codex account and give its GitHub App read access to the repository.

Add and order Agent, Conversation, Review, Input, Push branch, and Open PR steps. Human zones show
where work waits for a response. Each checkpoint can require a repository maintainer or allow anyone
with repository access. Review defaults to maintainers; Input and Conversation default to all
repository members.

A **Conversation** step is an Agent that asks one question at a time, each with a few suggested
answers and room for your own, and continues after every answer. When the agent has nothing left
to ask, it sums up and asks whether planning is finished; choose **Yes, carry on** to start the
next step, or **End planning now** on any question to stop early. Turn on **Skip when the issue
needs no questions** to let the agent skip the step when it has no questions before anyone was
asked; the run shows its reason. To plan only some issues, use two workflows triggered by
different Linear statuses, for example a "Needs planning" status for **Conversation → Agent → Review
→ Push branch → Open PR** and "Todo" for a workflow without the Conversation step.
Machine workflows can choose a Codex or Claude model or use the project's default. All Agent steps
in a job must use compatible providers of the same kind so they can share the conversation.
Model changes are available when that provider supports them. If its configuration becomes
incompatible during a job, cancel the job and run it again after correcting the workflow.

Choose **Create workflow** and pick a template to open an unsaved draft. Use **Review and open a pull request**
to set up a publishing workflow on a Machine or VM.

**Copy** reads the saved workflow and opens an independent, unsaved draft in the selected repository. Source edits and run history are excluded. Save the draft to create the copy. A VM workflow copied to another repository starts from the destination's default branch. Copies start with automatic triggering Off and no trigger.

**Push branch** commits the saved result, including normal commit hooks, and pushes the job's branch.
For VM workflows, set **Commit subject** on the Push step if your repository requires a specific
format, such as `fix({{issueKey}}): update {{workflowName}}`. `{{issueKey}}` is available on runs
triggered by Linear. Leave the field blank to use `chore: update` followed by the workflow name.
Commit hooks can validate this message. A hook that rewrites it blocks VM publishing.
**Open PR** opens a pull request against the base selected when the job was accepted. Add a Push
after the latest Agent step and a Review before publishing when you want human approval.
On a VM, the GitHub App needs Contents write for Push and Pull requests write for Open PR.
Launchpad checks these permissions before the VM starts. If publishing fails, **Retry publishing**
continues from the saved result. Cancelled runs show any confirmed GitHub links and warn when the
outcome could not be verified. Machine publishing requires an updated Linux or macOS executor,
and Machine PR publishing supports GitHub.

After a VM workflow finishes, choose **Continue in VM** to return to its conversation and checkout.
Launchpad resumes or restores the workspace when it is still available. You can keep working in chat
or the terminal, then commit and choose **Push** to update the run's branch and any pull request it
already opened. **Saved results** opens the workflow's recorded changes even after its workspace expires.

Anyone with repository access can run a Machine workflow with a description of the task and inspect the
shared job. Jobs wait while the selected machine is offline or busy. Each accepted job uses its own
worktree and one shared agent conversation. Inspect the saved result and diff before approving a
Review. Answer an Input checkpoint to supply context for later steps. Responses are retained as
history, and response drafts remain available while waiting for the machine to acknowledge them.

Use **Keep draft and leave** to leave a new workflow editor with the draft and any pending save
still available in this session. Open the repository’s Workflows catalog and choose **Resume draft**
to continue editing or recover the save. **Discard and leave** removes local edits. A save already
submitted may still complete. Save errors retain edits, and **Retry original save** checks the
saved version before submitting again. Reloading or restarting the app does not restore unsaved drafts.

When automatic triggering is available on your relay, open **Trigger settings** in the editor.
Choose an allowed Linear workspace, a team, and either issue creation or entry into a selected
status. Optional labels must all match. Organization admins can connect Linear and grant
repository access from the editor without leaving the draft. A VM target also requires the
organization's GitHub App and Codex account.
Automatic VM runs write the repository's env files and wait for an organization VM slot.

**Save** applies the rule and its On/Off setting to future events. The catalog shows the saved
state and any source or target problem. Turning Off preserves existing jobs and manual Run.
Use **Save Off only** in a VM workflow to turn off its trigger while keeping other edits in the draft.
Archiving disables automation, and restoring leaves it Off.

Before an automatic job is handed to its environment, Launchpad reads the issue’s current title,
description, status and labels. Comments and images are excluded. The run keeps those details even
if the issue changes later. Open the run and expand its saved issue details to see what the workflow
used. Later team, status or label changes do not cancel a job already created by an event. Offline
or busy environments leave jobs queued. If issue context exceeds 32,000 characters including its
metadata, shorten the description and refresh the run. Launchpad does not start with truncated
requirements. Source or issue access problems hold the run and show recovery guidance. Disconnecting
a source prevents new handoffs. Work already marked Starting may continue. Use Cancel run to stop
existing work.

Open **Workflow Runs** below your threads to follow active runs across the repositories you can
access. Select a run to see its progress or respond when it needs review or input.

**Runs** opens with active jobs, oldest first, including jobs from archived workflows. Use
**Needs attention** to find human checkpoints, pauses and blocked jobs, or **History** for completed
runs, newest first. Load more runs to reach older history or further active jobs. Refresh starts from
the first page and picks up status changes. If starting a run loses its reply, check active runs
before explicitly starting another; it may create an additional job.

Runs marked **Started by workflow** and their automatic prompts identify the workflow that
started them. Human checkpoint responses still identify the person who responded.

While an Agent is running in a VM, open the run details to see its current tool and last activity.
On web and desktop, **Conversation** shows the Agent’s messages in order. You can reopen the run
and read earlier updates from the same attempt. When an Input answer or review feedback starts
the Agent, that response appears above its replies. Choose **Open conversation** for the full
read-only thread.

If Codex reports that the model is at capacity, the VM keeps the Agent’s work and retries the
same step after 30 seconds, one minute, and two minutes. Run details shows the pending retry.
If the third retry also hits capacity, the run pauses.

For VM workflows, run details open saved Agent results on the **Conversation** tab. Switch to
**Changes** to inspect the diff for that result. At Review, choose **Request changes** to write
feedback. At Input, answer the workflow's question directly. When a Conversation step asks a
question, pick an answer or write your own. Reply fields appear only for people allowed to respond
to the current step.

You can read earlier results and their captured attachments without connecting to the VM,
even after its disk expires. Select the current result again to respond. Saved results remain
with the thread until it is permanently deleted.

A VM workflow waits for **Saving result** before advancing. If saving fails, maintainers and admins
can use **Retry saving** without rerunning the Agent. Cancel remains available. Patches larger than
10 MB or containing restricted/binary output cannot count as a complete saved review; the error
explains when a new run is required. Safely captured failed or cancelled Agent results are labelled
with their outcome. After confirmed execution cleanup, maintainers and admins can permanently
delete the workflow thread and its results/workspace from the saved-result view.

Request changes sends feedback to the Review's chosen earlier Agent step in the same worktree.
Earlier inputs and results remain valid; later steps run again and need fresh human responses.
Rework retains the files already prepared rather than restoring an older copy. Setup and background
previews remain available through intermediate checkpoints and rework, without running setup again.
At completion, the job stops setup and checks the final saved result before releasing the worktree.
If cleanup or completion fails, use **Retry approval** or **Retry completion** when offered. Confirmed
cleanup is reused. Rework keeps using the same published branch and PR. A closed or merged PR needs attention; the job will not open a replacement.

If publishing loses a reply, use **Retry publishing action** when offered. The job checks the saved commit, remote branch, and PR before attempting more work. An uncertain PR creation may remain paused if its identity cannot be confirmed. Cancellation cannot undo an existing push or PR.

Archive workflows to prevent new runs without deleting their history. Already accepted runs continue with their saved definition; queued jobs wait for restore or cancellation. Restore requires a valid execution target.

Maintainers can pause an accepted job from its job view. The current automatic step, including Agent
preparation or publishing, finishes before the pause takes effect; later steps wait. Setup and previews stay
running. Resume before answering checkpoints or retrying work. Resume preserves unanswered
checkpoints and any failure requiring recovery. Requests saved while a machine is offline remain
pending until it acknowledges them. Queued jobs and jobs on older machines do not offer Pause.

Maintainers can cancel jobs or explicitly retry failed preparation. Cancellation stays pending
until the machine confirms that work stopped; prepared files and history are retained. Review
protects the saved result from ordinary chat and git changes until approval or cancellation.
If stopping fails or is interrupted by a restart, use **Retry cancellation** to finish stopping
the job. Uncertain prompt delivery pauses the job; cancel it before starting again. Cancellation
also dismisses that uncertain delivery. If setup ownership has been lost, the job keeps its workspace.
When the recovery message asks for a host restart, restart the executor machine and retry cleanup;
restarting Launchpad alone is insufficient. Automatic host-restart recovery is unavailable on Windows.

Automatic cleanup covers ordinary setup programs and background previews. Projects must arrange
cleanup for Docker containers, system services, and other independently managed services.

On mobile, open **Settings → Workflow jobs** to inspect a job, answer checkpoints, approve results,
request changes, open the PR, retry publishing, pause, resume, or cancel. Workflow creation
and manual Run are available on web and desktop.

### Env files

Env files are the `.env` files a repository needs while it runs, such as one per app in a
monorepo. On web or desktop, repository maintainers and organization admins manage them under
**Settings → Organization → Repositories → Env files**, or in the VM workflow editor under
**Workflow settings → Repository → Env files**. Add a file by its path from the repository root,
such as `apps/web/.env`, then add its keys one by one or paste several lines at once.

When this machine has a checkout of the repository, **Import** finds its `.env` files that git
doesn't track, skipping templates such as `.env.example`, and shows what each one would add or
update. Chosen files merge into the saved env files: keys from the checkout update or add, and saved
keys the checkout doesn't have stay. An empty value in the checkout never replaces a saved one. After you register a repository from a checkout on this machine,
**Import env files** offers the same.

Mark credentials as secret. A saved secret can be replaced but never viewed, and run output hides
it. Secrets shorter than 8 characters are saved but not hidden from run output, because such short
text also appears in ordinary output. Pasted keys with names such as `DEPLOY_TOKEN`, or URLs that
contain a password, are suggested as secrets. All of a repository's env files together can hold
up to 256 KiB of paths, keys and values.

Every VM workflow run writes all of the repository's env files into its checkout before setup and
keeps the files it started with. They never appear in the run's changes or pushes. If the
repository already has something at an env file's path or where one of its folders would go,
such as a committed `.env` or a symlink, the run keeps the repository's version, skips that env
file and shows a warning. Values are not added to the environment of the setup script or the agent's
commands, so a setup script that needs one should read the file. To rotate a credential, update
the env file and start a fresh run.

Anyone who can run or continue the repository's VM workflows can have the agent read these files,
including their secrets.

## Boards

A board moves a repository's Linear issues through stages, one card per issue. Open it from the
repository's **Board** tab in Workflows or with **Open board** in the command palette. When a
repository has a board, **Workflows** in the sidebar and **Settings → Organization → Repositories →
Manage workflows** open it. Boards need Launchpad Connect and are available on web and desktop.

Maintainers and admins choose **Create board**, or **Copy from repository** to reuse another
board's stages. A copy brings no cards, and its intake starts off.

The board's **Settings** edit its stages. A stage without steps holds cards until someone moves
them. A stage with steps runs them on a VM when a card arrives, then the agent sends the card to
one of the stage's routes, or to its default route. New cards start in the landing stage. If
someone saves the board while you edit, reload and choose whether to keep your edits.

**Intake** turns Linear issues into cards. Choose a team, the status that makes an issue a card,
any labels it must have, and optionally an In Progress status the issue moves to when an agent
first works on it. Intake needs a Linear workspace that an organization admin allowed for the
repository under [Workflow sources](#workflow-sources). A card closes when its issue is completed,
canceled, archived, moved to another team, or loses an intake label. **Closed cards** lists them.

Drag a card to another stage or use **Move to…**. Moving a card whose job is still running, or
waits on a Review or Input, cancels that work after you confirm. A card stops when its job fails
or is cancelled, when the agent gives no usable route, or after being sent back too many times.
Move it or choose **Run again**. The trail on each card shows its recent moves: indigo for an
agent, amber for a person, and red for a stop.

When you approve a Review for a board job, choose where the card goes next. The default route is
preselected and the agent's choice is labelled. Cards that need you or have stopped appear in the
sidebar under **Workflow Runs**, in place of their stage jobs. Open a card to see its stage history
and handoff notes.

On mobile, **Settings → Needs you** lists the same cards by repository and stage, and the home
screen's **Workflow Runs** shows them too. Open a card to run its stage again, move it, or open its
job to answer a Review or Input.

## Machines

Machines are existing computers an admin connects to the organization. Every member can see
the list. In **Settings → Organization → Machines**, choose **Connect your own machine**.
On the target computer, [install the dependencies for your Launchpad checkout](../operations/development.md).
Run the copied setup command from that checkout's root in a shell such as Bash or Zsh.
Leave the server running while the machine is in use. To restart it, rerun the same command
from the checkout. It reuses the machine's saved enrollment. An unused invitation expires
after one day. If it expires, disconnect the unused entry and create another.

Once enrolled, the machine appears alongside your environments on every signed-in client.
An admin can disconnect it from Organization settings. Disconnecting removes organization
access and its managed connection; it keeps the computer's files and running server.

Managed Docker and Hetzner machine creation has been retired in favor of thread VMs. Existing
managed compute needs cleanup by its host operator.

Its projects remain listed on Start when the machine is offline. They are labelled **Offline** and
cannot be opened until that machine reconnects. This retained catalog contains only project and
repository names plus the machine association; it does not sync files or chat history. Admins see
every cataloged project without a separate repository grant. Members see projects for repositories
on which they hold a role.

### Working on a machine together

Your repository access determines which projects and threads you can open. Organization admins
can access every repository. Machines share their filesystem and agent tools, so people using
the same machine must trust one another with the files and capabilities available on it.

Prompts use a [shared queue](composer.md#shared-threads-on-organization-machines). Anyone with
access to the thread can edit or remove pending prompts, steer the running turn, and stop or
resume the queue. Removing a person's access keeps work the machine already accepted.

Access removal can show **Pending** while a machine is offline or cannot reach Launchpad Connect.
That machine may continue honoring its last confirmed permissions until it receives the change.
Removal completes once all affected machines confirm enforcement.

A machine is shared, so a thread on it can have several people in it at once. Every prompt
someone sends shows their name and picture above it, the way a chat does, so nobody has to
guess who asked for what. Nothing is attributed on your own machine, where the only person
is you.

While you have a thread open on a machine, everyone else looking at that thread sees a small
note above the composer saying you are there, and while you are writing a prompt it says you
are typing. The note disappears when you leave the thread, close the app, or stop typing for a
few seconds. Your own devices never show you to yourself. The mobile app does the same.

Names come from your Launchpad Connect profile. Change your name or picture there and new
sessions pick it up; prompts you already sent keep the name you had when you sent them.

Machines come with the provider tools installed, and they sign in with the organization's
[provider accounts](#provider-accounts) — nobody signs in on a machine. A machine you connect
yourself installs any provider tool it is missing the first time it starts, and every machine
keeps its own Launchpad up to date: when a new version is released, machines fetch it and restart
themselves within half an hour, with no one logging in. Signing in to a
provider on a machine directly (**Settings → Providers**, with the machine selected) still works
and stays on that machine until the organization shares a new account for that provider.

The organization has a limit on how many connected machines it can hold at once;
ask us to raise it when you hit it.

## Thread VM policy

To start a new thread in a dedicated VM, choose **Run on → New private VM** before sending
your first message. Launchpad copies your current checkout, including uncommitted changes and
the ignored `.env` files you choose, and sends the message when the VM is ready. Cancelling setup keeps your draft.

Start a thread with the default Codex provider on your machine, then use **Run on → Private VM**
to transfer its workspace and conversation to a dedicated VM. The first version uploads your local checkout rather than
cloning its remote repository, so this move does not require a GitHub App. The move waits for
the current turn to finish, then runs before waiting prompts. It keeps those prompts with the
conversation. To move later, reorder the move in the shared queue before it starts. A paused queue
stays paused until you resume it. Use **Run on** again to move back to an eligible machine.
Selecting the machine you started on automatically returns the thread to its original project.
If that project is no longer available, Launchpad explains the problem rather than choosing another folder.
The move also waits for active threads, checkpoints, setup tasks and open terminals sharing the
same checkout. Worktrees outside the selected checkout can keep working. Pending prompts wait
until the snapshot is ready. Manually paused queues stay paused. A move to a private VM includes
tracked files and new files Git has not ignored, including staged and unstaged changes in that
checkout. If the checkout has Git-ignored `.env` files, Launchpad lists them first: check the
ones the VM needs. Launchpad remembers the choice for the project. Other Git-ignored data and
generated dependencies stay on the machine. If the checkout changes after you choose, the move
stops; use **Choose files again** to cancel it and pick again. With Git 2.36 or later, linked
worktrees nested inside that checkout stay on the machine too. If Codex needs a file left on the
machine to resume the conversation, Launchpad identifies the file and stops the move.
When the thread moves back, Launchpad uses a separate worktree if the original checkout contains
local files or changes that must be preserved.
Close local terminals when their work is finished. Programs detached from those terminals are outside
this guard; stop any that could change the checkout during the move. If Launchpad cannot confirm
that managed work has stopped, the move stays queued with an explanation. Cancel it to continue locally.
During preparation, choose [the organization's Codex account or personal sign-in](#codex-for-vms).
For [Git access inside the VM](./source-control.md#git-inside-a-private-vm), connect the organization's
GitHub App. New commits use its bot identity; moving the checkout itself still works without GitHub.
Unsent drafts follow the thread on the device making the move. If both locations have a draft,
choose which one to continue; Launchpad keeps the other copy. Reattach any files whose original
machine is no longer reachable before sending them.
After a saved workspace expires, **Reset VM** keeps the conversation and rebuilds the workspace
from the Git commit the VM started from. Everything else in the VM is lost, including uncommitted
changes and `.env` files, and queued prompts stay paused until you resume them.

If a VM becomes unavailable, open its controls and choose **Recover from backup…**.
Recovery restores the selected workspace backup and the independently saved conversation;
workspace changes made after the backup may be lost. Queued prompts remain paused.
When the conversation or attachments are not completely saved, recovery stays unavailable
and keeps the existing data.
Open **Settings → VM threads** to read saved conversations without starting a VM. Resume or restore
the VM only when you want to work in it. Restoring a workspace keeps the prompt queue paused.

Admins can configure the organization's VM limits and inactivity policy in
**Settings → Organization → Thread VMs**. The timezone controls which days count toward
idle deletion; Saturdays and Sundays are excluded. Saved workspace retention uses calendar days.
Settings show which automatic actions Launchpad Connect has enabled. Other members can view the current policy.
