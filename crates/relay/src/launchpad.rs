use std::time::Duration;

use js_sys::{Date, Function, Reflect};
use relay_protocol::{
    CloseReason, ConnectionId, MAX_APPS, MAX_PAYLOAD, MAX_QUEUED, MAX_WAITING, MAX_WAITING_PAYLOAD,
    PING, PING_INTERVAL, PONG, Role, SILENCE_LIMIT, ToRelay, ToServer, WAITING_LIMIT,
};
use serde::{Deserialize, Serialize};
use wasm_bindgen::JsValue;
use worker::{
    DurableObject, Env, Error, Headers, Request, Response, Result, State, WebSocket,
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
    Server {
        /// When it last sent something, give or take [`PING_INTERVAL`]. Pings are not included.
        heard: u64,
    },
    /// An app that the server has not accepted yet.
    Waiting {
        id: ConnectionId,
        since: u64,
        sent: usize,
    },
    App {
        id: ConnectionId,
        /// See [`Link::Server::heard`].
        heard: u64,
    },
    /// Closed by us, though the other side may not have noticed yet.
    Closed,
}

/// The tag on the server's socket.
const SERVER: &str = "server";
/// The tag on every app's socket. Each has its connection ID as a second tag.
const APP: &str = "app";

/// How many app sockets there can be. An app that was told to go and does not answer keeps its
/// socket, so this is more than [`MAX_APPS`] and [`MAX_WAITING`] together.
const MAX_SOCKETS: usize = 2048;
/// How much can wait for all receivers together. They share 128 MB with other Launchpads.
const MAX_QUEUED_IN_ALL: usize = 8 * MAX_QUEUED;

/// The header with the [`CloseReason`] for turning an app away. The Worker closes the socket then,
/// so that it never gets here.
const REFUSAL: &str = "Relay-Refusal";

/// Why a Launchpad turned an app away, if it did.
pub fn refusal(response: &Response) -> Result<Option<CloseReason>> {
    let code = response.headers().get(REFUSAL)?;
    Ok(code
        .and_then(|code| code.parse().ok())
        .and_then(CloseReason::from_code))
}

impl DurableObject for Launchpad {
    fn new(state: State, _env: Env) -> Self {
        // Answered by Cloudflare without waking us up.
        if let Ok(ping) = WebSocketRequestResponsePair::new(PING, PONG) {
            state.set_websocket_auto_response(&ping);
        }
        Self { state }
    }

    /// Takes in a connection. The Worker has checked it: a server that gets here is the real one.
    async fn fetch(&self, request: Request) -> Result<Response> {
        self.sweep();
        let pair = WebSocketPair::new()?;
        match Role::from_path(&request.path()) {
            Some((_, Role::Server)) => self.connect_server(&pair.server)?,
            Some((_, Role::App)) => {
                if let Some(reason) = self.connect_app(&pair.server)? {
                    let headers = Headers::new();
                    headers.set(REFUSAL, &reason.code().to_string())?;
                    return Ok(Response::empty()?.with_headers(headers));
                }
            }
            None => return Response::error("Not found", 404),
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
            Link::Server { heard } => {
                if is_over(heard, PING_INTERVAL) {
                    attach(&socket, &Link::Server { heard: now() })?;
                }
                self.pass_to_app(&socket, &bytes);
            }
            Link::App { id, heard } => {
                if is_over(heard, PING_INTERVAL) {
                    attach(&socket, &Link::App { id, heard: now() })?;
                }
                self.pass_to_server(&socket, id, &bytes);
            }
            Link::Waiting { id, since, sent } => {
                let sent = sent + bytes.len().max(1024);
                if sent > MAX_WAITING_PAYLOAD {
                    self.end(&socket, CloseReason::NotAccepted);
                } else {
                    attach(&socket, &Link::Waiting { id, since, sent })?;
                    self.pass_to_server(&socket, id, &bytes);
                }
            }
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
        // Answers the goodbye. Fails if there was none, or if we said it first.
        let _ = socket.close(None, None::<&str>);
        self.lost(&socket);
        Ok(())
    }

    async fn websocket_error(&self, socket: WebSocket, _error: Error) -> Result<()> {
        self.lost(&socket);
        Ok(())
    }
}

impl Launchpad {
    /// Puts a server in place of the one before. That one is often long dead: a server that lost
    /// its network comes back before anyone notices it was gone.
    fn connect_server(&self, socket: &WebSocket) -> Result<()> {
        let before = self.server();
        self.take_in(socket, &[SERVER])?;
        if let Some((before, _)) = before {
            self.end(&before, CloseReason::Replaced);
        }
        attach(socket, &Link::Server { heard: now() })
    }

    /// Connects an app to the server, or says why not.
    fn connect_app(&self, socket: &WebSocket) -> Result<Option<CloseReason>> {
        let Some((server, _)) = self.server() else {
            return Ok(Some(CloseReason::Offline));
        };
        if !self.make_room() {
            return Ok(Some(CloseReason::Full));
        }
        let id = self.unused_id()?;
        self.take_in(socket, &[APP, &id.to_string()])?;
        let (since, sent) = (now(), 0);
        attach(socket, &Link::Waiting { id, since, sent })?;
        if send(&server, ToServer::Opened(id)).is_err() {
            self.end(socket, CloseReason::Offline);
        }
        Ok(None)
    }

    /// Whether one more app fits. Strangers must not keep the others out, so if many are waiting,
    /// the oldest of them makes way.
    fn make_room(&self) -> bool {
        let sockets = self.state.get_websockets_with_tag(APP);
        let mut accepted = 0;
        let mut waiting = Vec::new();
        for socket in &sockets {
            match link(socket) {
                Link::App { .. } => accepted += 1,
                Link::Waiting { since, .. } => waiting.push((since, socket)),
                Link::Server { .. } | Link::Closed => {}
            }
        }
        if waiting.len() >= MAX_WAITING
            && let Some((_, oldest)) = waiting.iter().min_by_key(|(since, _)| since)
        {
            self.end(oldest, CloseReason::NotAccepted);
        }
        accepted < MAX_APPS && sockets.len() < MAX_SOCKETS
    }

    /// The same as [`State::accept_websocket_with_tags`], which panics if there are too many.
    fn take_in(&self, socket: &WebSocket, tags: &[&str]) -> Result<()> {
        let tags = tags.iter().map(|&tag| tag.into()).collect();
        let state = self.state.as_raw();
        Ok(state.accept_websocket_with_tags(socket.as_ref(), tags)?)
    }

    fn pass_to_app(&self, server: &WebSocket, bytes: &[u8]) {
        match ToRelay::decode(bytes) {
            Ok(ToRelay::Accept(id)) => {
                if let Some(app) = self.app(id) {
                    let _ = attach(&app, &Link::App { id, heard: now() });
                }
            }
            Ok(ToRelay::Message(_, payload)) if payload.len() > MAX_PAYLOAD => {
                self.end(server, CloseReason::TooLarge);
            }
            Ok(ToRelay::Message(id, payload)) => {
                if let Some(app) = self.app(id) {
                    if self.has_room(&app, payload) {
                        // Fails only if the app is gone, and then we are told separately.
                        let _ = app.send_with_bytes(payload);
                    } else {
                        self.end(&app, CloseReason::TooFast);
                    }
                }
            }
            Ok(ToRelay::Close(id)) => {
                if let Some(app) = self.app(id) {
                    close(&app, CloseReason::Refused);
                }
            }
            Err(_) => self.end(server, CloseReason::Malformed),
        }
    }

    fn pass_to_server(&self, app: &WebSocket, id: ConnectionId, payload: &[u8]) {
        if payload.len() > MAX_PAYLOAD {
            self.end(app, CloseReason::TooLarge);
            return;
        }
        let Some((server, heard)) = self.server() else {
            self.end(app, CloseReason::Offline);
            return;
        };
        if self.is_silent(&server, heard) {
            // This ends the app's connection, too.
            self.end(&server, CloseReason::Silent);
        } else if !self.has_room(&server, payload) {
            self.end(app, CloseReason::TooFast);
        } else if send(&server, ToServer::Message(id, payload)).is_err() {
            self.end(app, CloseReason::Offline);
        }
    }

    /// Whether a payload can be sent without filling up our memory.
    fn has_room(&self, receiver: &WebSocket, payload: &[u8]) -> bool {
        let queued = |socket: &WebSocket| {
            let socket: &worker::web_sys::WebSocket = socket.as_ref();
            socket.buffered_amount() as usize
        };
        let sockets = self.state.get_websockets();
        queued(receiver) + payload.len() <= MAX_QUEUED
            && sockets.iter().map(queued).sum::<usize>() + payload.len() <= MAX_QUEUED_IN_ALL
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
        let _ = attach(socket, &Link::Closed);
        self.tell_others(&was);
    }

    fn tell_others(&self, gone: &Link) {
        match gone {
            // The next server knows nothing about these apps, so they have to connect again.
            Link::Server { .. } => {
                for app in self.state.get_websockets_with_tag(APP) {
                    if !matches!(link(&app), Link::Closed) {
                        close(&app, CloseReason::Offline);
                    }
                }
            }
            Link::Waiting { id, .. } | Link::App { id, .. } => {
                if let Some((server, _)) = self.server() {
                    let _ = send(&server, ToServer::Closed(*id));
                }
            }
            Link::Closed => {}
        }
    }

    /// Ends every connection that ran out of time. A phone that loses its network does not say
    /// goodbye, so without this it would count as connected.
    fn sweep(&self) {
        for socket in self.state.get_websockets() {
            match link(&socket) {
                Link::Waiting { since, .. } if is_over(since, WAITING_LIMIT) => {
                    self.end(&socket, CloseReason::NotAccepted);
                }
                Link::Server { heard } | Link::App { heard, .. }
                    if self.is_silent(&socket, heard) =>
                {
                    self.end(&socket, CloseReason::Silent);
                }
                _ => {}
            }
        }
    }

    fn is_silent(&self, socket: &WebSocket, heard: u64) -> bool {
        is_over(heard, SILENCE_LIMIT) && is_over(self.last_ping(socket), SILENCE_LIMIT)
    }

    /// The server's socket, and when it was last heard.
    fn server(&self) -> Option<(WebSocket, u64)> {
        let sockets = self.state.get_websockets_with_tag(SERVER);
        sockets.into_iter().find_map(|socket| match link(&socket) {
            Link::Server { heard } => Some((socket, heard)),
            _ => None,
        })
    }

    fn app(&self, id: ConnectionId) -> Option<WebSocket> {
        let sockets = self.state.get_websockets_with_tag(&id.to_string());
        sockets
            .into_iter()
            .find(|socket| !matches!(link(socket), Link::Closed))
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

fn attach(socket: &WebSocket, link: &Link) -> Result<()> {
    socket.serialize_attachment(link)
}

fn send(server: &WebSocket, message: ToServer) -> Result<()> {
    server.send_with_bytes(message.encode())
}

fn close(socket: &WebSocket, reason: CloseReason) {
    // Both fail only if the socket is already closed.
    let _ = attach(socket, &Link::Closed);
    let _ = socket.close(Some(reason.code()), Some(format!("{reason:?}")));
}

fn now() -> u64 {
    worker::Date::now().as_millis()
}

fn is_over(since: u64, limit: Duration) -> bool {
    u128::from(now().saturating_sub(since)) > limit.as_millis()
}
