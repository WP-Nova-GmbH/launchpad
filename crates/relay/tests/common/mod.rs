use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream as StdTcpStream},
    os::unix::process::CommandExt,
    process::{Child, Command, Stdio},
    sync::{
        LazyLock,
        atomic::{AtomicU32, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

use futures_util::{SinkExt, StreamExt};
use relay_protocol::{
    CloseReason, ConnectionId, LaunchpadId, PING, PONG, Role, SigningKey, ToRelay, ToServer,
    answer_challenge,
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
        let process = Command::new("sh")
            .arg("-c")
            .arg(format!(
                "npx --yes wrangler@4.177.0 dev --ip 127.0.0.1 --port {port} --inspector-port 0 \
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
        while status(&relay.host, "/") != Some(200) {
            assert!(started.elapsed() < Duration::from_secs(600), "no relay");
            thread::sleep(Duration::from_millis(200));
        }
        relay
    });
    &RELAY
}

fn status(host: &str, path: &str) -> Option<u16> {
    let mut stream = StdTcpStream::connect(host).ok()?;
    stream.set_read_timeout(Some(PATIENCE)).ok()?;
    write!(
        stream,
        "GET {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n"
    )
    .ok()?;
    let mut response = String::new();
    stream.read_to_string(&mut response).ok()?;
    response.split(' ').nth(1)?.parse().ok()
}

pub async fn get(path: &str) -> u16 {
    status(&relay().host, path).expect("the relay answers")
}

/// Every test has its own Launchpad.
pub fn key(seed: u8) -> SigningKey {
    SigningKey::from_bytes(&[seed; 32])
}

pub fn launchpad(key: &SigningKey) -> LaunchpadId {
    LaunchpadId::from(key)
}

fn request(role: Role, key: &SigningKey, address: &str) -> Request<()> {
    let url = format!("ws://{}{}", relay().host, role.path(&launchpad(key)));
    let mut request = url.into_client_request().expect("the URL is right");
    // Cloudflare sets this itself outside of tests.
    request.headers_mut().insert(
        "CF-Connecting-IP",
        address.parse().expect("the address fits in a header"),
    );
    request
}

pub async fn upgrade_status(key: &SigningKey, address: &str) -> u16 {
    match connect_async(request(Role::App, key, address)).await {
        Ok((_, response)) => response.status().as_u16(),
        Err(tungstenite::Error::Http(response)) => response.status().as_u16(),
        Err(error) => panic!("{error}"),
    }
}

struct Socket(WebSocketStream<MaybeTlsStream<TcpStream>>);

impl Socket {
    async fn connect(role: Role, key: &SigningKey) -> Self {
        // Another address each time, to stay clear of the limit per caller.
        static CALLER: AtomicU32 = AtomicU32::new(0);
        let [_, a, b, c] = CALLER.fetch_add(1, Ordering::Relaxed).to_be_bytes();
        let request = request(role, key, &format!("10.{a}.{b}.{c}"));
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
    /// Connects without answering the challenge.
    pub async fn claim(key: &SigningKey) -> Self {
        Self(Socket::connect(Role::Server, key).await)
    }

    pub async fn connect(key: &SigningKey) -> Self {
        let mut server = Self::claim(key).await;
        server.answer(key, &relay().host).await;
        server.expect(ToServer::Ready).await;
        server
    }

    pub async fn answer(&mut self, key: &SigningKey, host: &str) {
        let message = self.next().await.expect("the relay sends a challenge");
        let Ok(ToServer::Challenge(challenge)) = ToServer::decode(&message) else {
            panic!("expected a challenge, got {message:?}");
        };
        let answer = answer_challenge(key, host, &challenge);
        self.send(ToRelay::Answer(answer)).await;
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

    /// Checks that the connection is open and that nothing else had arrived on it.
    pub async fn expect_alive(&mut self) {
        self.0.send(Message::text(PING)).await;
        self.0.expect_text(PONG).await;
    }

    pub async fn expect_close(&mut self, reason: CloseReason) {
        // A challenge may have arrived that nobody looked at.
        loop {
            match self.0.next().await {
                Message::Binary(bytes) if bytes.first() == Some(&1) => {}
                Message::Close(Some(frame)) => {
                    assert_eq!(CloseReason::from_code(frame.code.into()), Some(reason));
                    return;
                }
                other => panic!("expected {reason:?}, got {other:?}"),
            }
        }
    }
}

pub struct App(Socket);

impl App {
    pub async fn connect(key: &SigningKey) -> Self {
        Self(Socket::connect(Role::App, key).await)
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

    pub async fn leave(mut self) {
        self.0.0.close(None).await.expect("the connection closes");
    }
}
