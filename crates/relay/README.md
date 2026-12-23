# Relay

Brings the phone and desktop apps to a Launchpad server that has no open ports. Both sides dial out to the relay, and it passes messages between them without storing them. It also signs people in and keeps the settings of their organization the same on all their devices. It runs on Cloudflare Workers.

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

## Set up signing in

People sign in with [Clerk](https://clerk.com). Without this, the relay still connects apps and servers, but nobody can sign in.

### On your computer

```sh
cargo run -p clerk-setup
```

This needs no account at Clerk. It makes a temporary instance there, switches on what the relay needs, and writes the settings into the file `.dev.vars` in this folder, which has a secret key in it. Git ignores it.

- To start again with a new instance and no people in it, delete `.dev.vars`, run it again and restart the relay. Clerk allows only a few new instances in a short time.
- To keep the instance, open the link in `.dev.vars` and sign in to Clerk.

### On Cloudflare

This takes an instance of your own. In the [Clerk Dashboard](https://dashboard.clerk.com):

1. **Organization settings**: select **Enable Organizations**, then **Membership optional**. The relay makes the organization itself. With **Membership required**, Clerk would ask people for one before they get to the app.
2. **OAuth applications**, **Settings** tab: under **Access token format**, select **JWT access tokens**. This counts for all OAuth applications of the instance, so check first whether another one needs the other format.
3. **OAuth applications**: add one named "Launchpad".
   - Scopes: `openid` and `offline_access`
   - Redirect URI: `http://127.0.0.1:34340/callback`
   - Turn on **Public**, and leave the consent screen on
4. Copy its **Client ID**. The secret key of the instance is on the **API keys** page, and the issuer is the **Frontend API URL** there.

`CLERK_ISSUER` and `CLERK_CLIENT_ID` belong in `wrangler.jsonc`. They are not secret. The key is, so it never goes into a file there. This asks for it:

```sh
npx wrangler@4.177.0 secret put CLERK_SECRET_KEY
```

The tests use a stand-in for Clerk ([relay-testing](../relay-testing/src/lib.rs)), so after changes to signing in, also try it with a real instance.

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
| Devices of one organization | 1,024 at a time, and 32 of one person |
| Settings of one organization | 1 MiB, and 64 KiB for each |
| A device connected to its organization | One hour. Then it shows its sign-in again, by itself |
| An app its server has not accepted | 64 KiB. After 30 seconds, it is gone as soon as another connects |

There is no limit on how many messages a connection can send, and Cloudflare charges for them. It can cap what Durable Objects may cost, but once that cap is reached the relay takes no new connections until you raise it or the next bill starts. So set an alert well below the cap.
