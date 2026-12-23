# Launchpad architecture

Launchpad is new code, written in Rust wherever that is possible. Nothing is carried over from the T3 Code fork or its relay, and there is no ready-made agent engine underneath.

## The parts

| Part | Runs on | Built with |
| --- | --- | --- |
| **Server** | Your infrastructure | Rust, one program to install: axum for the API, SQLite for the data |
| **Engine**, part of the server | Your infrastructure | Rust. Plans a story, runs the agents, repeats until every criterion passes, asks a person when needed |
| **Workers** | Your infrastructure | The same Rust program, started as a worker |
| **Relay** | Our Cloudflare account | Rust on Cloudflare Workers, with one Durable Object per Launchpad and one per organization |
| **Sign-in** | Clerk | Accounts and organizations. The apps send people to Clerk in their browser |
| **Web, desktop and phone apps** | Browser, computer, phone | Rust with Dioxus: one codebase, styled with HTML and CSS from [DESIGN.md](DESIGN.md) |

## Rules

- **The server owns the work.** Stories, runs, logs and keys live there and nowhere else.
- **The relay connects, and keeps the settings.** It passes messages between an app and a server without storing them. If it is down, Launchpad keeps working and the browser still reaches it directly.
- **The relay cannot read those messages.** App and server encrypt what they send each other, with keys the relay never sees.
- **Settings are the same everywhere.** What someone configures in an app, such as the organization's projects, is stored on the relay and reaches every device right away. It also works offline: changes wait on the device, and if two people change the same thing, the change that arrives last counts. The relay can read settings, so keys and passwords never belong in them.
- **Signing in is all it takes.** Someone new gets an organization in the background. Nobody has to set one up.
- **A server is its key.** Each server makes its own key pair, and the public half is its address on the relay. A server has nothing to register, and nobody can claim someone else's Launchpad.
- **One program, one command.** Server and worker are the same file. A single machine needs nothing else to start.
- **Shared types.** Server, relay and apps use the same Rust types for everything they send each other.
- **Agents are separate programs.** The engine talks to them through the Agent Client Protocol, so Claude Code, Codex and later agents look the same to it.

## What is not Rust

- The agents, and the small adapters that connect Claude Code and Codex to the protocol. The adapters are Node packages, so a worker needs Node for now.
- Styles, which are CSS.
- A little Swift and Kotlin in the phone app, for push notifications.

## To prove first

These are the two bets that could change the plan, so they come before anything is built on top of them:

1. **The interface in Dioxus.** Its phone and desktop apps draw the page in the system's web view, which suits our design, but the framework is young. The desktop app has its first screens: signing in, projects and settings ([how to run it](crates/app/README.md)). Still to show: the "For you" screen looks and feels right in the browser, on the desktop and on an iPhone.
2. **The relay in Rust on Cloudflare.** The building blocks are there, including connections that sleep while idle. The relay is built and works in Cloudflare's local runtime ([how to run it](crates/relay/README.md)). Still to show: a phone outside the network opens "For you" from a server that has no open ports.

If Dioxus fails, only the interface changes: the same screens as a web app inside Tauri, which is also Rust. The server, engine and relay stay as they are.
