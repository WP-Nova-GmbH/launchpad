# Launchpad

**Launchpad takes a story from an idea to a tested, reviewed pull request, and asks a person only when there is a real decision to make. It runs on your own infrastructure.**

We build it for ourselves first. Anyone else can run it too.

## Why we build it

Agents write code faster than we can move it, test it and review it. Four things hold us back:

- **Trying a change is hard.** A second branch needs a second checkout and a second database.
- **Work waits for people.** An issue stays where it is until someone moves it, so agents sit idle.
- **Runs are hard to follow.** Long runs produce walls of text, but not a clear answer to "how far is it?"
- **Quality depends on who started the work.** Everyone has their own skills and review habits.

## What it does

You describe a change and what has to be true when it is done. Agents plan it, build it, test it and review each other, and go round again until every criterion passes. If there is something to see, you get a link to the running app and try it. Then you approve it or say what should change. A developer merges.

| Person | What they do in Launchpad |
| --- | --- |
| Stakeholder | Asks for a change, tries the result, approves it or asks for changes |
| Developer | Writes stories, decides, reviews, merges, and works directly with an agent on harder tasks |
| Admin | Looks after agents, workflows, limits and access |

## Where it runs

Launchpad is self-hosted. You install it on your own machine or server, connect your project and your agents, and start.

| You run | We run |
| --- | --- |
| Launchpad itself, the agents, the previews and the database | A relay on Cloudflare that connects the phone and desktop apps to your Launchpad and keeps their settings in sync. People sign in with Clerk |

Your code, stories, keys and test data stay with you, apart from what your agents send to their model provider. The relay stores only what you configure in the apps, such as the names of your projects, so that it is the same on all your devices.

## What we hold to

1. **People decide, agents do the rest.** Agents settle details themselves and write down what they chose, so it can be undone.
2. **Try it when there is something to try.** A change you can see comes as a running app behind a link. A change you can't see comes with what was checked instead, and no empty preview.
3. **One decision, one screen.** A question comes with the options, a recommendation and what depends on it. The full log is one click away.
4. **It is always clear what is happening and why.** One line says the current step, how many criteria pass, how long it has taken and what is in the way.
5. **We agree on "done" before work starts.** A story without criteria gets a question first, not code.
6. **Every change gets the same care.** The checks belong to the workflow, not to the person who started it.
7. **Everyone uses the same product.** Stakeholders and developers see the same screens. The role decides how much is on them.
8. **Linear and Launchpad always agree.** Stories live in both, and a change in one shows up in the other.
9. **Nothing touches real customers.** Agents and previews only get test data and test keys.
10. **Easy to set up, easy to use.** If something needs a manual, we make it simpler.

## What it is not

- **Not a coding agent.** It runs the ones we already like, such as Claude Code and Codex, side by side.
- **Not a replacement for Linear.** Teams that plan in Linear keep doing that.
- **Not a chat window.** Talking to an agent is there when you need it, but the story is what you follow.
- **Not a wrapper around someone else's engine.** We build our own, in Rust, from good existing libraries. How it fits together is in [ARCHITECTURE.md](ARCHITECTURE.md).

## The way there

1. **Previews for pull requests that have something to try**, on one real project and on our own servers.
2. **One full loop** on that project: from ready, through build, test and review, to a decision.
3. **The phone and desktop apps**, connected through the relay.
4. **More projects and more workers**, each project with its own workflow.
5. **Stories that keep moving on their own**, with questions asked in Slack or through Odena.
6. **The first stakeholder** takes a story through alone.
7. **The first team that isn't us** installs it without our help.

## Not decided yet

- Do preview links go through our relay, or does everyone bring their own address?
- Which project gets previews first?
- Under which licence do other people get Launchpad? Every library we use has to allow it.
- Can shared workers use personal Claude and ChatGPT subscriptions, or do they need API keys?
- Which choices always go to a person, whatever the agents think?
- Which proposals from the spec do we accept? Points 5 and 9 above, and part of point 1, rest on them (P1, P3, P4 and P7).

Based on the Launchpad spec of 23 December 2026, which holds the detailed requirements. Where the two differ, this page is newer.
