# App

The Launchpad app for Mac, Windows and Linux. People sign in, get an organization in the background, and everything they configure is on all their devices right away.

The screens are here. Signing in and syncing are in [client](../client/src/lib.rs), which the phone app can use too.

## Run it

You need Rust, and on Linux the [libraries for Dioxus](https://dioxuslabs.com/learn/0.7/getting_started/). Set up signing in once, which needs no account:

```sh
cargo run -p clerk-setup
```

Start the relay in `crates/relay`, and leave it running:

```sh
npx wrangler@4.177.0 dev
```

Then start the app:

```sh
cargo run -p app
```

The app uses the relay on your computer. For another one, set its address:

```sh
LAUNCHPAD_RELAY=https://relay.example.com cargo run -p app
```

Set it for `cargo build --release -p app`, and the app keeps that address.

## What it leaves on the computer

The sign-in is in the system's place for passwords, such as Keychain on a Mac. Settings and changes that still have to sync are in the app's data folder, on a Mac `~/Library/Application Support/ai.WP-Nova.Launchpad`. Each relay has its own. Signing out removes both.

## Test it

```sh
cargo test -p app -p client
```

This also draws every screen into `target/tmp/screens`, to look at in a browser. The tests of the client start the relay in Cloudflare's local runtime, so they need Node.
