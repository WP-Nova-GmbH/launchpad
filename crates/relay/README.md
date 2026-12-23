# Relay

Brings the phone and desktop apps to a Launchpad server that has no open ports. Both sides dial out to the relay, and it passes messages between them. It runs on Cloudflare Workers and stores nothing.

What is said on the connections is described in [relay-protocol](../relay-protocol/src/lib.rs), which the server and the apps use too.

## Run and test

You need Rust and Node 22.19 or later. The first run downloads the other tools and takes a few minutes. These work from anywhere in the repository:

```sh
cargo test --workspace                       # everything but one slow test, half a minute
cargo test --workspace -- --include-ignored  # everything, two minutes
```

The tests start the relay in Cloudflare's local runtime and connect to it as servers and apps. To run it by itself, in this folder:

```sh
npx wrangler@4.177.0 dev
```

## Put it on Cloudflare

In this folder, signed in to the Cloudflare account it should run in:

```sh
npx wrangler@4.177.0 deploy
```

Anyone who runs a Launchpad can use the relay. To keep costs in hand, a caller can open 120 connections a minute, a Launchpad can have 256 apps connected, and a message can be 1 MiB. Cloudflare can also cap what Durable Objects may cost in total, which is worth setting.

A new version cuts all connections for a moment. Servers and apps have to connect again by themselves.
