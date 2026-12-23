//! Runs the relay in Cloudflare's local runtime, for tests. Needs Node, for `wrangler`.

#![allow(
    clippy::expect_used,
    reason = "a test that panics has failed, and that is all"
)]

mod clerk;

use std::{
    fs,
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    os::unix::process::CommandExt,
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

pub use clerk::{Claims, Clerk};

/// A relay of its own on a free port.
pub struct Relay {
    pub host: String,
    /// Closes when the tests end, however they end, and that stops the relay.
    _process: Child,
}

impl Relay {
    /// Starts a relay. It keeps what it stores in the directory `state`, which is emptied first:
    /// it may be from an earlier version. `vars` are its settings, as in `wrangler.jsonc`.
    pub fn start(state: &str, vars: &[(&str, &str)]) -> Self {
        let port = TcpListener::bind("127.0.0.1:0")
            .and_then(|listener| listener.local_addr())
            .expect("there is a free port")
            .port();
        let _ = fs::remove_dir_all(state);
        let process = Command::new("sh")
            .args(["-c", "\"$@\" & read -r _; kill 0", "sh"])
            .args(["npx", "--yes", "wrangler@4.177.0", "dev"])
            .args(["--ip", "127.0.0.1", "--port", &port.to_string()])
            .args(["--inspector-port", "0", "--persist-to", state])
            .arg("--show-interactive-dev-session=false")
            // Instead of `.dev.vars`, which may have the developer's own settings.
            .args(["--env-file", "/dev/null"])
            .args(
                vars.iter()
                    .flat_map(|(name, value)| ["--var".to_owned(), format!("{name}:{value}")]),
            )
            .env("WRANGLER_HIDE_BANNER", "true")
            .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../relay"))
            .process_group(0)
            .stdin(Stdio::piped())
            .spawn()
            .expect("wrangler starts");
        let relay = Self {
            host: format!("127.0.0.1:{port}"),
            _process: process,
        };
        let started = Instant::now();
        // The first build downloads and compiles everything.
        while relay.get("/").is_none_or(|(status, _)| status != 200) {
            assert!(started.elapsed() < Duration::from_secs(600), "no relay");
            thread::sleep(Duration::from_millis(200));
        }
        relay
    }

    /// Status and body of the answer to a plain request, if there is one.
    pub fn get(&self, path: &str) -> Option<(u16, String)> {
        let host = &self.host;
        let mut stream = TcpStream::connect(host).ok()?;
        stream
            .set_read_timeout(Some(Duration::from_secs(10)))
            .ok()?;
        write!(
            stream,
            "GET {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n"
        )
        .ok()?;
        let mut response = String::new();
        stream.read_to_string(&mut response).ok()?;
        let (head, body) = response.split_once("\r\n\r\n")?;
        Some((head.split(' ').nth(1)?.parse().ok()?, body.to_owned()))
    }
}
