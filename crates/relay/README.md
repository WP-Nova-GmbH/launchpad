# Relay

Brings the phone and desktop apps to a Launchpad server that has no open ports. Both sides dial out to the relay, and it passes messages between them. It runs on Cloudflare Workers and stores nothing.

What is said on the connections is described in [relay-protocol](../relay-protocol/src/lib.rs), which the server and the apps use too.

## Run and test

You need Rust and Node 22.19 or later. The first run downloads the other tools and takes a few minutes. These work from anywhere in the repository:

```sh
cargo test --workspace                       # everything but the slow tests, half a minute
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

So far the relay has run in the local runtime only. After the first deploy, check that an app that stops reading is cut off after a few megabytes: this relies on `bufferedAmount`, which works locally but is not explained in Cloudflare's documentation.

A new version cuts all connections for a moment. Servers and apps have to connect again by themselves.

## Limits

Anyone who runs a Launchpad can use the relay, so it guards itself:

| What | Limit |
| --- | --- |
| New connections | About 120 a minute for one address and 1,200 for one IPv6 network, in each Cloudflare location |
| Accepted apps on one Launchpad | 256, and 128 from one network |
| One message | 1 MiB |
| Waiting for a slow receiver | 4 MiB, less when many are slow. Then the app is cut off |
| An app its server has not accepted | 64 KiB. After 30 seconds, it is gone as soon as another connects |

There is no limit on how many messages a connection can send, and Cloudflare charges for them. It can cap what Durable Objects may cost, but once that cap is reached the relay takes no new connections until you raise it or the next bill starts. So set an alert well below the cap.
