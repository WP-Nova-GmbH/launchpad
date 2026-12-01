---
status: accepted
---

# Workflow automation connections are organization-managed

For VM-backed repository workflows, organization admins manage automation connection,
reconnection, disconnection and explicit repository access. Repository maintainers configure
triggers using the connections their repository is allowed to use. This replaces the existing
person-owned management of native workflow sources; personal issue-tracker connections remain
separate. Connection administration follows the organization while workflow definitions remain
owned by repositories.

Linear automation uses a [workspace app installation](https://linear.app/developers/oauth-actor-authorization)
with its own identity. Jira Cloud initially uses
[user-authorized OAuth](https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/),
accepting dependence on the authorizing Jira account's permissions to avoid a separate
site-installed app deployment. Organization management does not turn that Jira grant into an app
identity; another administrator reconnects by authorizing access again. Personal prompt
connections are not automatically shared with workflows.

The automation connection receives issue events and reads issue details. To let workflows move
Linear issues, an organization admin can grant write access to the existing installation.
Repository maintainers choose when to use status updates and select the destinations from the
trigger's Linear team.

The relay updates the triggering issue at Agent and Review milestones so workflow agents can
operate without Linear write credentials. Launchpad remains the source of run progress. The
relay retries Linear failures independently of the workflow and gives manual issue moves priority.
