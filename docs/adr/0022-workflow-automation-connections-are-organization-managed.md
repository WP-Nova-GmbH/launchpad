---
status: accepted
---

# Workflow automation connections are organization-managed

For repository boards, organization admins manage automation connection, reconnection,
disconnection and explicit repository access. Repository maintainers configure their board's
intake using the connections their repository is allowed to use
([ADR-0024](./0024-boards-move-linear-issues-through-stages.md)). This replaces the existing
person-owned management of native workflow sources; personal issue-tracker connections remain
separate. Connection administration follows the organization while boards remain owned by
repositories.

Linear automation uses a [workspace app installation](https://linear.app/developers/oauth-actor-authorization)
with its own identity. Jira Cloud initially uses
[user-authorized OAuth](https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/),
accepting dependence on the authorizing Jira account's permissions to avoid a separate
site-installed app deployment. Organization management does not turn that Jira grant into an app
identity; another administrator reconnects by authorizing access again. Personal prompt
connections are not automatically shared with workflows.

The automation connection receives issue events, which feed only board intake, and reads issue
details. To let boards move Linear issues, an organization admin can grant write access to the
existing installation. Repository maintainers choose whether intake moves issues and select the
In Progress status from the intake's Linear team.

The relay moves a card's issue to In Progress the first time an agent starts on the card, and again
the first time after the card reopens, so workflow agents can operate without Linear write
credentials. These card status writes replace the earlier writes at each job's Agent and Review
milestones. Launchpad remains the source of stage progress, and stage names never reach Linear.
The relay retries Linear failures independently of the card's jobs and gives manual issue moves
priority.
