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

Private VMs have separate [Codex for VMs](#codex-for-vms) and [Claude for VMs](#claude-for-vms)
connections.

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

## Claude for VMs

Claude threads in private VMs run through your organization's Claude gateway, not through anyone's
own Claude login. An admin connects it once in **Settings → Organization → Claude for VMs** with the
gateway's base URL and a token. The token stays with Launchpad Connect and never reaches a VM.
**Test again** checks the gateway; **Disconnect…** stops new Claude work in VMs.

While Claude for VMs is not connected, Claude threads can't move into a private VM; ask an admin to
connect it. A Claude thread already in a VM shows a note above the composer while the gateway is
disconnected or failing, and its turns fail until an admin fixes it. The thread continues once the
gateway works again, without restarting the VM.

Before a Claude thread with earlier turns moves, Launchpad asks you to confirm who runs it next:
the organization's gateway in a VM, or the Claude login on the machine it moves back to. Inside a
VM a thread keeps its provider; move it back to a machine to switch. Titles, branch names and
commit messages for Claude threads in VMs use Claude Haiku through the gateway.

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

Type `/` in a stage Agent's instructions, in **Request changes**, or in private VM chat and
choose an organization skill. Workflow selections work with Codex on VMs. For example, pick your
team's `review` skill when requesting changes. The Agent revising that step gets the skill and its
helper files. Other steps keep their own selections.
Each new Agent pass loads the latest copy. If someone has removed a required skill, restore it
under the same name and retry from the job.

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

Repository maintainers choose an allowed connection in their board's [intake](#boards). After a
repository's access is withdrawn, an organization admin must grant it again, and a maintainer then
chooses the connection again in the board's intake.

An organization admin can reconnect the same Linear workspace and keep the repository grants.
Disconnect removes Launchpad's authorization and blocks new cards and starts. Work already
Starting or running can continue. Use **Cancel run** to stop it. If the relay needs configuration,
ask the relay operator to check it.

Manage Linear connections and intake in the web or desktop app. Mobile shows source health.

## Boards

A board moves a repository's Linear issues through stages, one card per issue, and is how work
runs on a repository. Open it from **Workflows** in the sidebar or the command palette and choose
a repository, or from **Settings → Organization → Repositories → Manage workflows**. Boards need
Launchpad Connect and are available on web and desktop.

Maintainers and admins choose **Create board**, or **Copy from repository** to reuse another
board's stages. A copy brings no cards, and its intake starts off.

If a repository had workflows before boards, Launchpad generated its board from them: a Todo
stage where new cards land, one stage per VM workflow in their old order, each sending cards on to
the next, and a Done stage. Its intake is filled in from the workflows' Linear trigger where they
had one, but starts off: nothing reaches the board until a maintainer or admin reviews
**Linear intake** and turns it on. Turning intake on also adds cards for matching issues already
in Linear. Machine workflows were not carried over, and workflows that could not become stages are
listed in the board's **Configure** tab with the reason. The board's **History** keeps the
repository's runs from before boards readable, newest first, for everyone who can see the board.

In the board's **Configure** tab, select a stage to rename it, edit its steps, and choose which
stages its cards can move to and which of them is the default.
Reorder stages and steps by dragging them or from their menus.

A stage without steps holds cards until someone moves them. A stage with steps runs them on a VM
when a card arrives, then the agent sends the card to one of the stage's routes, or to its default
route. New cards start in the landing stage. To change it, select **Linear intake** and choose
**Lands in**.

Changes to stages and intake are kept until you choose **Save** or **Discard**. Save stores them
all, except intake settings that are still unfinished. If someone saves the board while you edit,
reload and choose whether to keep your edits. If someone changed Linear intake while you edited it,
your intake changes can't be saved: choose **Discard** to load theirs, then edit again.

**Linear intake** turns Linear issues into cards. Choose a team, the status that makes an issue a
card, any labels it must have, and optionally, under **Set the issue to**, the status the issue
moves to when an agent first works on it. Intake needs a Linear workspace that an organization admin
allowed for the repository under [Workflow sources](#workflow-sources). A card closes when its issue
is completed, canceled, archived, moved to another team, or loses an intake label. Closed cards are
listed under **Closed**, below the stages. A closed card returns to the landing stage when its issue
matches the intake again.

Drag a card to another stage or choose **Move to** in its menu. Moving a card whose job is still
running, or waits on a Review or Input, cancels that work after you confirm. A card stops when its
job fails or is cancelled, when the agent gives no usable route, or after being sent back too many
times. Move it or choose **Run this stage again**. Each card shows its recent moves and whether an
agent or a person made them.

To start a card over, for example after changing a stage's workflow, choose **Reset card** in its
menu on the web or desktop. Anything the card is running or waiting on is cancelled, its VM and
unpushed work are deleted, and it starts again in the landing stage. Notes from before the reset no
longer reach its agents, and the next stage starts from the current base branch. The card keeps its
history, branch and pull request, and the next push puts the new work on top.

Every stage of a card works in the card's own VM, on one branch and one pull request. Open a card
to see its timeline of stages, handoff notes, branch and pull request, and to continue its
conversation in the VM until the card closes. When you approve a Review, choose where the card
goes next. The default route is preselected and the agent's choice is labelled. Cards that need
you or have stopped appear in the sidebar under **Workflow Runs**.

On mobile, **Settings → Needs you** lists the same cards by repository and stage, and the home
screen's **Workflow Runs** shows them too. Open a card to run its stage again, move it, or open its
job to answer a Review or Input, approve results, request changes, open the PR, retry publishing,
pause, resume, or cancel.

### Stage steps

A stage runs Agent, Conversation, Review, Input, Push branch, and Open PR steps in order. Agents
use the organization's Codex connection, and the organization's GitHub App needs read access to
the repository. Each checkpoint can require a repository maintainer or allow anyone with
repository access. Review defaults to maintainers; Input and Conversation default to all
repository members.

A **Conversation** step is an Agent that asks one question at a time, each with a few suggested
answers and room for your own, and continues after every answer. When the agent has nothing left
to ask, it sums up and asks whether planning is finished; choose **Yes, carry on** to start the
next step, or **End planning now** on any question to stop early. Turn on **Skip when the issue
needs no questions** to let the agent skip the step when it has no questions before anyone was
asked; the job shows its reason.

**Push branch** commits the saved result, including normal commit hooks, and pushes the card's
branch. Set **Commit subject** if your repository requires a specific format, such as
`fix({{issueKey}}): update {{workflowName}}`, where `{{workflowName}}` is the stage's name. Leave
the field blank to use `chore: update` followed by the stage name. Commit hooks can validate this
message. A hook that rewrites it blocks publishing. **Open PR** opens a pull request against the
board's base branch, and a later stage's Push branch or Open PR updates the same pull request. Add
a Push after the latest Agent step and a Review before publishing when you want human approval.
The GitHub App needs Contents write for Push and Pull requests write for Open PR. Launchpad checks
these permissions before the VM starts. If publishing fails, **Retry publishing** continues from
the saved result. Cancelled jobs show any confirmed GitHub links and warn when the outcome could
not be verified.

### Stage jobs

A card entering a stage with steps starts one job, which waits for an organization VM slot. The
job reads the issue's current title, description, status and labels when it starts; comments and
images are excluded, and later issue edits do not change what it was told. Open the job and
expand its saved issue details to see what it used. If issue context exceeds 32,000 characters
including its metadata, shorten the description and refresh the job. Launchpad does not start with
truncated requirements. Source or issue access problems hold the job and show recovery guidance.

While an Agent is running, the job shows its current tool and last activity. On web and desktop,
**Conversation** shows the Agent's messages in order, and **Changes** the diff of each saved
result. Choose **Open conversation** for the full read-only thread.

If Codex reports that the model is at capacity, the VM keeps the Agent's work and retries the
same step after 30 seconds, one minute, and two minutes. The job shows the pending retry. If the
third retry also hits capacity, the job pauses.

Inspect the saved result and diff before approving a Review. At Review, choose **Request changes**
to write feedback. At Input, answer the question directly. When a Conversation step asks a
question, pick an answer or write your own. Reply fields appear only for people allowed to respond
to the current step. Responses are retained as history.

You can read earlier results and their captured attachments without connecting to the VM, even
after its disk expires. Select the current result again to respond. Saved results remain with the
thread until it is permanently deleted.

If the card loses its VM, Launchpad restores a backup when available. Otherwise it rebuilds
the workspace from the original base commit and the latest saved result. If that result cannot
be verified, the job waits for recovery. Reset the card only if you want to start over without
the earlier work.

A job waits for **Saving result** before advancing. If saving fails, maintainers and admins can
use **Retry saving** without rerunning the Agent. Cancel remains available. Patches larger than
10 MB or containing restricted/binary output cannot count as a complete saved review; the error
explains when the stage must run again. Safely captured failed or cancelled Agent results are
labelled with their outcome.

Request changes sends feedback to the Review's chosen earlier Agent step in the same workspace.
Earlier inputs and results remain valid; later steps run again and need fresh human responses.
Rework retains the files already prepared rather than restoring an older copy. Setup and background
previews remain available through checkpoints and rework, without running setup again. If cleanup
or completion fails, use **Retry approval** or **Retry completion** when offered. Rework keeps
using the card's branch and PR. A closed or merged PR needs attention; Launchpad will not open a
replacement.

If publishing loses a reply, use **Retry publishing action** when offered. The job checks the saved
commit, remote branch, and PR before attempting more work. An uncertain PR creation may remain
paused if its identity cannot be confirmed. Cancellation cannot undo an existing push or PR.

Maintainers can pause a job from its job view. The current automatic step, including Agent
preparation or publishing, finishes before the pause takes effect; later steps wait. Setup and
previews stay running. Resume before answering checkpoints or retrying work. Resume preserves
unanswered checkpoints and any failure requiring recovery. Queued jobs do not offer Pause.

Maintainers can cancel jobs or explicitly retry failed preparation. Cancellation stays pending
until Launchpad confirms that work stopped; prepared files and history are retained, and the card
stops where it is. Review protects the saved result from ordinary chat and git changes until
approval or cancellation. If stopping fails or is interrupted by a restart, use **Retry
cancellation** to finish stopping the job. Uncertain prompt delivery pauses the job; cancel it
before starting again. Cancellation also dismisses that uncertain delivery.

### Env files

Env files are the `.env` files a repository needs while it runs, such as one per app in a
monorepo. On web or desktop, repository maintainers and organization admins manage them under
**Settings → Organization → Repositories → Env files**. Add a file by its path from the repository
root, such as `apps/web/.env`, then add its keys one by one or paste several lines at once.

When this machine has a checkout of the repository, **Import** finds its `.env` files that git
doesn't track, skipping templates such as `.env.example`, and shows what each one would add or
update. Chosen files merge into the saved env files: keys from the checkout update or add, and saved
keys the checkout doesn't have stay. An empty value in the checkout never replaces a saved one. After you register a repository from a checkout on this machine,
**Import env files** offers the same.

If someone edits the file while you work, reload to keep independent changes. For conflicting
keys, choose which edits to keep before saving. A saved secret may have changed even when its
name looks the same.

Mark credentials as secret. A saved secret can be replaced but never viewed, and run output hides
it. Secrets shorter than 8 characters are saved but not hidden from run output, because such short
text also appears in ordinary output. Pasted keys with names such as `DEPLOY_TOKEN`, or URLs that
contain a password, are suggested as secrets. All of a repository's env files together can hold
up to 256 KiB of paths, keys and values.

Every workflow run writes all of the repository's env files into its checkout before setup and
keeps the files it started with. They never appear in the run's changes or pushes. If the
repository already has something at an env file's path or where one of its folders would go,
such as a committed `.env` or a symlink, the run keeps the repository's version, skips that env
file and shows a warning. Values are not added to the environment of the setup script or the agent's
commands, so a setup script that needs one should read the file. To rotate a credential, update
the env file. Cards that reach their first stage with steps afterwards use the new value; cards
already under way keep the files they started with.

Anyone who can move the repository's cards or continue their conversations can have the agent
read these files, including their secrets.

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
your first message, then choose what the VM starts from. **Your local checkout** copies your
current checkout, including uncommitted changes. **A new branch** starts clean from a pushed
branch such as `main`, under a name you choose. **An existing branch** continues work on a branch
that is already pushed. Both branch options use the project's Git remote and leave uncommitted
changes on your machine. If a branch name looks taken but you recently deleted it, choose
**Check on remote at launch**. Launchpad checks new names on the remote before copying the
workspace. If you only see the local checkout option, check the project's remote and update
the source machine and Launchpad Connect. In all three cases, Launchpad copies the ignored
`.env` files you choose and sends the message when the VM is ready. Cancelling setup keeps your
draft and your choices.

Start a thread with the default Codex or Claude provider on your machine, then use **Run on → Private VM**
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
local files or changes that must be preserved. Git on the destination machine must ignore the
private `.env` files coming back from the VM. If the destination needs an ignore rule, add each
listed file to the destination repository’s `.git/info/exclude`, then retry. If Launchpad cannot
protect a path or finds more than 256 ignored env files, back up the affected files securely
outside the VM before removing them from the checkout and retrying.
Close local terminals when their work is finished. Programs detached from those terminals are outside
this guard; stop any that could change the checkout during the move. If Launchpad cannot confirm
that managed work has stopped, the move stays queued with an explanation. Cancel it to continue locally.
For a Codex thread, choose [the organization's Codex account or personal sign-in](#codex-for-vms)
during preparation. Claude threads use [Claude for VMs](#claude-for-vms).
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
