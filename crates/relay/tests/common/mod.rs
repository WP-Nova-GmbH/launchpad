use std::{
    fs,
    io::{Read, Write},
    net::{TcpListener, TcpStream as StdTcpStream},
    os::unix::process::CommandExt,
    process::{Child, Command, Stdio},
    sync::{
        LazyLock,
        atomic::{AtomicU32, Ordering},
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use futures_util::{SinkExt, StreamExt};
use relay_protocol::{
    CHALLENGE_PATH, CloseReason, ConnectionId, LaunchpadId, PING, PONG, Role, SigningKey, ToRelay,
    ToServer, authorize,
};
use tokio::{net::TcpStream, time::timeout};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{self, Message, client::IntoClientRequest, http::Request},
};

const PATIENCE: Duration = Duration::from_secs(10);

pub struct Relay {
    pub host: String,
    /// Closes when the tests end, however they end, and that stops the relay.
    _process: Child,
}

/// The relay that all tests share.
pub fn relay() -> &'static Relay {
    static RELAY: LazyLock<Relay> = LazyLock::new(|| {
        let port = TcpListener::bind("127.0.0.1:0")
            .and_then(|listener| listener.local_addr())
            .expect("there is a free port")
            .port();
        let host = format!("127.0.0.1:{port}");
        // Nothing from earlier runs, which may have been of another version.
        let state = concat!(env!("CARGO_TARGET_TMPDIR"), "/relay-state");
        let _ = fs::remove_dir_all(state);
        let process = Command::new("sh")
            .arg("-c")
            .arg(format!(
                "npx --yes wrangler@4.177.0 dev --ip 127.0.0.1 --port {port} --inspector-port 0 \
                 --persist-to '{state}' \
                 --show-interactive-dev-session=false & read -r _; kill 0"
            ))
            .env("WRANGLER_HIDE_BANNER", "true")
            .current_dir(env!("CARGO_MANIFEST_DIR"))
            .process_group(0)
            .stdin(Stdio::piped())
            .spawn()
            .expect("wrangler starts");
        let relay = Relay {
            host,
            _process: process,
        };
        let started = Instant::now();
        // The first build downloads and compiles everything.
        while http(&relay.host, "/").is_none_or(|(status, _)| status != 200) {
            assert!(started.elapsed() < Duration::from_secs(600), "no relay");
            thread::sleep(Duration::from_millis(200));
        }
        relay
    });
    &RELAY
}

fn http(host: &str, path: &str) -> Option<(u16, String)> {
    let mut stream = StdTcpStream::connect(host).ok()?;
    stream.set_read_timeout(Some(PATIENCE)).ok()?;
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

pub async fn get(path: &str) -> u16 {
    http(&relay().host, path).expect("the relay answers").0
}

pub async fn challenge() -> u64 {
    let (_, body) = http(&relay().host, CHALLENGE_PATH).expect("the relay answers");
    body.lines()
        .find_map(|line| line.parse().ok().filter(|&number| number > 1_000_000))
        .expect("the relay sends a challenge")
}

pub fn sign(key: &SigningKey, host: &str, challenge: u64) -> String {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("it is after 1970");
    let now = u64::try_from(now.as_millis()).expect("it fits for a long time");
    authorize(key, host, challenge, now).expect("the challenge is plausible")
}

/// Every test has its own Launchpad.
pub fn key(seed: u8) -> SigningKey {
    SigningKey::from_bytes(&[seed; 32])
}

pub fn launchpad(key: &SigningKey) -> LaunchpadId {
    LaunchpadId::from(key)
}

fn request(role: Role, key: &SigningKey, address: &str, authorization: &str) -> Request<()> {
    let url = format!("ws://{}{}", relay().host, role.path(&launchpad(key)));
    let mut request = url.into_client_request().expect("the URL is right");
    let headers = request.headers_mut();
    let value = |text: &str| text.parse().expect("it fits in a header");
    // Cloudflare sets this itself outside of tests.
    headers.insert("CF-Connecting-IP", value(address));
    headers.insert("Authorization", value(authorization));
    request
}

/// What the relay answers to a connection: 101 if it takes it.
pub async fn knock(role: Role, key: &SigningKey, address: &str, authorization: &str) -> u16 {
    match connect_async(request(role, key, address, authorization)).await {
        Ok((_, response)) => response.status().as_u16(),
        Err(tungstenite::Error::Http(response)) => response.status().as_u16(),
        Err(error) => panic!("{error}"),
    }
}

/// Another address each time, to stay clear of the limits per caller.
pub fn new_address() -> String {
    static CALLER: AtomicU32 = AtomicU32::new(0);
    let [_, a, b, c] = CALLER.fetch_add(1, Ordering::Relaxed).to_be_bytes();
    format!("10.{a}.{b}.{c}")
}

struct Socket(WebSocketStream<MaybeTlsStream<TcpStream>>);

impl Socket {
    async fn connect(role: Role, key: &SigningKey, address: &str, authorization: &str) -> Self {
        let request = request(role, key, address, authorization);
        let (socket, _) = connect_async(request).await.expect("the relay connects");
        Self(socket)
    }

    async fn send(&mut self, message: Message) {
        self.0.send(message).await.expect("the message is sent");
    }

    async fn next(&mut self) -> Message {
        timeout(PATIENCE, self.0.next())
            .await
            .expect("something arrives in time")
            .expect("the connection is open")
            .expect("the message is whole")
    }

    async fn expect_text(&mut self, text: &str) {
        assert_eq!(self.next().await, Message::text(text));
    }

    async fn expect_close(&mut self, reason: CloseReason) {
        match self.next().await {
            Message::Close(Some(frame)) => {
                assert_eq!(CloseReason::from_code(frame.code.into()), Some(reason));
            }
            other => panic!("expected {reason:?}, got {other:?}"),
        }
    }
}

pub struct Server(Socket);

impl Server {
    pub async fn connect(key: &SigningKey) -> Self {
        let authorization = sign(key, &relay().host, challenge().await);
        Self::connect_with(key, &authorization).await
    }

    pub async fn connect_with(key: &SigningKey, authorization: &str) -> Self {
        Self(Socket::connect(Role::Server, key, &new_address(), authorization).await)
    }

    async fn next(&mut self) -> Option<Vec<u8>> {
        match self.0.next().await {
            Message::Binary(bytes) => Some(bytes.to_vec()),
            _ => None,
        }
    }

    pub async fn send(&mut self, message: ToRelay<'_>) {
        self.send_raw(&message.encode()).await;
    }

    pub async fn send_raw(&mut self, bytes: &[u8]) {
        self.0.send(Message::binary(bytes.to_vec())).await;
    }

    pub async fn expect(&mut self, message: ToServer<'_>) {
        let got = self.next().await.expect("a relay message");
        assert!(
            ToServer::decode(&got) == Ok(message),
            "unexpected message of {} bytes: {:?}",
            got.len(),
            &got[..got.len().min(40)]
        );
    }

    pub async fn expect_app(&mut self) -> ConnectionId {
        let got = self.next().await.expect("a relay message");
        match ToServer::decode(&got) {
            Ok(ToServer::Opened(id)) => id,
            other => panic!("expected an app, got {other:?}"),
        }
    }

    /// Waits for an app and accepts it.
    pub async fn accept_app(&mut self) -> ConnectionId {
        let id = self.expect_app().await;
        self.send(ToRelay::Accept(id)).await;
        id
    }

    /// Waits until the relay has worked through everything sent so far.
    pub async fn expect_caught_up(&mut self, app: &mut App, id: ConnectionId) {
        self.send(ToRelay::Message(id, b"caught up")).await;
        app.expect(b"caught up").await;
    }

    pub async fn expect_among_others(&mut self, message: ToServer<'_>) {
        loop {
            let got = self.next().await.expect("a relay message");
            if ToServer::decode(&got) == Ok(message) {
                return;
            }
        }
    }

    /// Checks that the connection is open and that nothing else had arrived on it.
    pub async fn expect_alive(&mut self) {
        self.0.send(Message::text(PING)).await;
        self.0.expect_text(PONG).await;
    }

    pub async fn expect_close(&mut self, reason: CloseReason) {
        self.0.expect_close(reason).await;
    }
}

pub struct App(Socket);

impl App {
    pub async fn connect(key: &SigningKey) -> Self {
        Self::connect_from(key, &new_address()).await
    }

    pub async fn connect_from(key: &SigningKey, address: &str) -> Self {
        Self(Socket::connect(Role::App, key, address, "").await)
    }

    pub async fn send(&mut self, payload: &[u8]) {
        self.0.send(Message::binary(payload.to_vec())).await;
    }

    pub async fn send_text(&mut self, text: &str) {
        self.0.send(Message::text(text)).await;
    }

    pub async fn expect(&mut self, payload: &[u8]) {
        match self.0.next().await {
            Message::Binary(got) => assert!(got == payload, "got {} other bytes", got.len()),
            other => panic!("expected a payload, got {other:?}"),
        }
    }

    pub async fn expect_text(&mut self, text: &str) {
        self.0.expect_text(text).await;
    }

    pub async fn expect_close(&mut self, reason: CloseReason) {
        self.0.expect_close(reason).await;
    }

    /// Reads everything up to the end of the connection. Returns how much that was.
    pub async fn read_until_close(&mut self, reason: CloseReason) -> usize {
        let mut size = 0;
        loop {
            match self.0.next().await {
                Message::Binary(bytes) => size += bytes.len(),
                Message::Close(Some(frame)) => {
                    assert_eq!(CloseReason::from_code(frame.code.into()), Some(reason));
                    return size;
                }
                other => panic!("expected {reason:?}, got {other:?}"),
            }
        }
    }

    /// Says goodbye and waits for the answer.
    pub async fn leave(mut self) {
        self.0.0.close(None).await.expect("the connection closes");
        assert!(matches!(self.0.next().await, Message::Close(_)));
    }
}
