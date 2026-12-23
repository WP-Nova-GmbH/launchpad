use js_sys::{Date, Function, Reflect};
use relay_protocol::{
    ANSWER_LIMIT, Challenge, CloseReason, ConnectionId, LaunchpadId, MAX_APPS, MAX_PAYLOAD, PING,
    PONG, Role, SILENCE_LIMIT, Signature, ToRelay, ToServer,
};
use serde::{Deserialize, Serialize};
use wasm_bindgen::JsValue;
use worker::{
    DurableObject, Env, Error, Request, Response, Result, State, Url, WebSocket,
    WebSocketIncomingMessage, WebSocketPair, durable_object,
    worker_sys::WebSocketRequestResponsePair,
};

/// Where the apps and the server of one Launchpad meet.
///
/// It stores nothing and keeps nothing in memory: all it knows is in the [`Link`] attached to each
/// socket. So Cloudflare can put it to sleep whenever nobody is talking, with the sockets open.
#[durable_object]
pub struct Launchpad {
    state: State,
}

/// What a socket is to this Launchpad. Times are in milliseconds since 1970.
#[derive(Serialize, Deserialize)]
enum Link {
    /// Says it is the server and has not proven it yet.
    Claim {
        host: String,
        challenge: Challenge,
        since: u64,
    },
    Server {
        since: u64,
    },
    App {
        id: ConnectionId,
        since: u64,
    },
    /// Closed by us, though the other side may not have noticed yet.
    Closed,
}

/// The tag on the server's socket and on those that claim to be it.
const SERVER: &str = "server";
/// The tag on every app's socket. Each has its connection ID as a second tag.
const APP: &str = "app";

impl DurableObject for Launchpad {
    fn new(state: State, _env: Env) -> Self {
        // Answered by Cloudflare without waking us up.
        if let Ok(ping) = WebSocketRequestResponsePair::new(PING, PONG) {
            state.set_websocket_auto_response(&ping);
        }
        Self { state }
    }

    async fn fetch(&self, request: Request) -> Result<Response> {
        let url = request.url()?;
        let Some((_, role)) = Role::from_path(url.path()) else {
            return Response::error("Not found", 404);
        };
        self.sweep();
        let pair = WebSocketPair::new()?;
        match role {
            Role::Server => {
                self.challenge(&pair.server, host(&url))?;
                self.state.storage().set_alarm(ANSWER_LIMIT).await?;
            }
            Role::App => self.open(&pair.server)?,
        }
        Response::from_websocket(pair.client)
    }

    async fn websocket_message(
        &self,
        socket: WebSocket,
        message: WebSocketIncomingMessage,
    ) -> Result<()> {
        let WebSocketIncomingMessage::Binary(bytes) = message else {
            self.end(&socket, CloseReason::Malformed);
            return Ok(());
        };
        match link(&socket) {
            Link::Claim {
                host, challenge, ..
            } => match ToRelay::decode(&bytes) {
                Ok(ToRelay::Answer(answer)) if self.is_proven(&host, &challenge, &answer) => {
                    self.welcome(&socket)?;
                }
                _ => self.end(&socket, CloseReason::Unproven),
            },
            Link::Server { .. } => self.pass_to_app(&socket, &bytes),
            Link::App { id, .. } => self.pass_to_server(&socket, id, &bytes),
            Link::Closed => {}
        }
        Ok(())
    }

    async fn websocket_close(
        &self,
        socket: WebSocket,
        _code: usize,
        _reason: String,
        _was_clean: bool,
    ) -> Result<()> {
        self.lost(&socket);
        Ok(())
    }

    async fn websocket_error(&self, socket: WebSocket, _error: Error) -> Result<()> {
        self.lost(&socket);
        Ok(())
    }

    /// Runs when a server had its time to answer a challenge.
    async fn alarm(&self) -> Result<Response> {
        self.sweep();
        let sockets = self.state.get_websockets_with_tag(SERVER);
        if sockets
            .iter()
            .any(|s| matches!(link(s), Link::Claim { .. }))
        {
            self.state.storage().set_alarm(ANSWER_LIMIT).await?;
        }
        Response::empty()
    }
}

impl Launchpad {
    /// Asks a socket to prove that it is the server.
    fn challenge(&self, socket: &WebSocket, host: String) -> Result<()> {
        let mut challenge = Challenge::default();
        getrandom::fill(&mut challenge).map_err(|error| Error::RustError(error.to_string()))?;
        self.state.accept_websocket_with_tags(socket, &[SERVER]);
        socket.serialize_attachment(Link::Claim {
            host,
            challenge,
            since: now(),
        })?;
        send(socket, &ToServer::Challenge(challenge))
    }

    fn is_proven(&self, host: &str, challenge: &Challenge, answer: &Signature) -> bool {
        let launchpad = self.state.id().name().and_then(|name| name.parse().ok());
        launchpad.is_some_and(|id: LaunchpadId| id.proves(host, challenge, answer))
    }

    /// Makes a socket the server, in place of the one before. That one is often long dead: a
    /// server that lost its network comes back before anyone notices it was gone.
    fn welcome(&self, socket: &WebSocket) -> Result<()> {
        if let Some(before) = self.server() {
            self.end(&before, CloseReason::Replaced);
        }
        socket.serialize_attachment(Link::Server { since: now() })?;
        send(socket, &ToServer::Ready)
    }

    /// Connects an app to the server, or closes its socket with the reason why not. A reason
    /// given as an HTTP status would not reach an app that runs in a web view.
    fn open(&self, socket: &WebSocket) -> Result<()> {
        let reason = match self.server() {
            None => CloseReason::Offline,
            Some(_) if self.apps().count() >= MAX_APPS => CloseReason::Full,
            Some(server) => {
                let id = self.unused_id()?;
                self.state
                    .accept_websocket_with_tags(socket, &[APP, &id.to_string()]);
                socket.serialize_attachment(Link::App { id, since: now() })?;
                if send(&server, &ToServer::Opened(id)).is_err() {
                    self.end(socket, CloseReason::Offline);
                }
                return Ok(());
            }
        };
        self.state.accept_web_socket(socket);
        close(socket, reason);
        Ok(())
    }

    fn pass_to_app(&self, socket: &WebSocket, bytes: &[u8]) {
        match ToRelay::decode(bytes) {
            Ok(ToRelay::Message(_, payload)) if payload.len() > MAX_PAYLOAD => {
                self.end(socket, CloseReason::TooLarge);
            }
            Ok(ToRelay::Message(id, payload)) => {
                if let Some(app) = self.app(id) {
                    // Fails only if the app is gone, and then we are told separately.
                    let _ = app.send_with_bytes(payload);
                }
            }
            Ok(ToRelay::Close(id)) => {
                if let Some(app) = self.app(id) {
                    close(&app, CloseReason::Refused);
                }
            }
            Ok(ToRelay::Answer(_)) | Err(_) => self.end(socket, CloseReason::Malformed),
        }
    }

    fn pass_to_server(&self, socket: &WebSocket, id: ConnectionId, payload: &[u8]) {
        if payload.len() > MAX_PAYLOAD {
            self.end(socket, CloseReason::TooLarge);
            return;
        }
        let passed_on = self
            .server()
            .is_some_and(|server| send(&server, &ToServer::Message(id, payload)).is_ok());
        if !passed_on {
            self.end(socket, CloseReason::Offline);
        }
    }

    /// Closes a socket and tells the other side.
    fn end(&self, socket: &WebSocket, reason: CloseReason) {
        let was = link(socket);
        close(socket, reason);
        self.tell_others(&was);
    }

    /// The same for a socket that closed by itself.
    fn lost(&self, socket: &WebSocket) {
        let was = link(socket);
        let _ = socket.serialize_attachment(Link::Closed);
        self.tell_others(&was);
    }

    fn tell_others(&self, gone: &Link) {
        match gone {
            // The next server knows nothing about these apps, so they have to connect again.
            Link::Server { .. } => {
                for app in self.apps() {
                    close(&app, CloseReason::Offline);
                }
            }
            Link::App { id, .. } => {
                if let Some(server) = self.server() {
                    let _ = send(&server, &ToServer::Closed(*id));
                }
            }
            Link::Claim { .. } | Link::Closed => {}
        }
    }

    /// Ends every connection that ran out of time. A phone that loses its network does not say
    /// goodbye, so without this it would count as connected.
    fn sweep(&self) {
        let now = now();
        let over = |since: u64, limit: std::time::Duration| {
            u128::from(now.saturating_sub(since)) >= limit.as_millis()
        };
        for socket in self.state.get_websockets() {
            match link(&socket) {
                Link::Claim { since, .. } if over(since, ANSWER_LIMIT) => {
                    self.end(&socket, CloseReason::Unproven);
                }
                Link::Server { since } | Link::App { since, .. }
                    if over(since.max(self.last_ping(&socket)), SILENCE_LIMIT) =>
                {
                    self.end(&socket, CloseReason::Silent);
                }
                _ => {}
            }
        }
    }

    fn server(&self) -> Option<WebSocket> {
        self.state
            .get_websockets_with_tag(SERVER)
            .into_iter()
            .find(|socket| matches!(link(socket), Link::Server { .. }))
    }

    fn apps(&self) -> impl Iterator<Item = WebSocket> {
        self.state
            .get_websockets_with_tag(APP)
            .into_iter()
            .filter(|socket| matches!(link(socket), Link::App { .. }))
    }

    fn app(&self, id: ConnectionId) -> Option<WebSocket> {
        self.state
            .get_websockets_with_tag(&id.to_string())
            .into_iter()
            .find(|socket| matches!(link(socket), Link::App { .. }))
    }

    fn unused_id(&self) -> Result<ConnectionId> {
        loop {
            let id = getrandom::u32().map_err(|error| Error::RustError(error.to_string()))?;
            if self.app(ConnectionId(id)).is_none() {
                return Ok(ConnectionId(id));
            }
        }
    }

    /// When Cloudflare last answered a ping on this socket, or 0. The `worker` crate has no
    /// function for this yet.
    fn last_ping(&self, socket: &WebSocket) -> u64 {
        let state: &JsValue = self.state.as_raw().as_ref();
        Reflect::get(state, &"getWebSocketAutoResponseTimestamp".into())
            .map(Function::from)
            .and_then(|function| function.call1(state, socket.as_ref()))
            .ok()
            .filter(|time| !time.is_null())
            .map_or(0, |time| Date::from(time).get_time() as u64)
    }
}

fn link(socket: &WebSocket) -> Link {
    socket
        .deserialize_attachment()
        .ok()
        .flatten()
        .unwrap_or(Link::Closed)
}

fn send(socket: &WebSocket, message: &ToServer) -> Result<()> {
    socket.send_with_bytes(message.encode())
}

fn close(socket: &WebSocket, reason: CloseReason) {
    // Both fail only if the socket is already closed.
    let _ = socket.serialize_attachment(Link::Closed);
    let _ = socket.close(Some(reason.code()), Some(format!("{reason:?}")));
}

/// The relay's address as the caller dialled it.
fn host(url: &Url) -> String {
    let host = url.host_str().unwrap_or_default();
    match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_owned(),
    }
}

fn now() -> u64 {
    worker::Date::now().as_millis()
}
