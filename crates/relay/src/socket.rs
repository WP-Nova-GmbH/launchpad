//! What the objects need to know about their sockets.

use std::time::Duration;

use js_sys::{Date, Function, Reflect};
use relay_protocol::{CloseReason, SILENCE_LIMIT};
use wasm_bindgen::JsValue;
use worker::{State, WebSocket, web_sys};

/// Whether nothing came from a socket for too long, not even a ping. `heard` is when it last sent
/// something else.
pub fn is_silent(state: &State, socket: &WebSocket, heard: u64) -> bool {
    is_over(heard, SILENCE_LIMIT) && is_over(last_ping(state, socket), SILENCE_LIMIT)
}

/// When Cloudflare last answered a ping on this socket, or 0. The `worker` crate has no function
/// for this yet.
fn last_ping(state: &State, socket: &WebSocket) -> u64 {
    let state: &JsValue = state.as_raw().as_ref();
    Reflect::get(state, &"getWebSocketAutoResponseTimestamp".into())
        .map(Function::from)
        .and_then(|function| function.call1(state, socket.as_ref()))
        .ok()
        .filter(|time| !time.is_null())
        .map_or(0, |time| Date::from(time).get_time() as u64)
}

/// How much is waiting for the other side to take it in.
pub fn queued(socket: &WebSocket) -> usize {
    let socket: &web_sys::WebSocket = socket.as_ref();
    socket.buffered_amount() as usize
}

/// Fails only if the socket is already closed, and then there is nothing left to do.
pub fn close(socket: &WebSocket, reason: CloseReason) {
    let _ = socket.close(Some(reason.code()), Some(format!("{reason:?}")));
}

pub fn now() -> u64 {
    worker::Date::now().as_millis()
}

pub fn is_over(since: u64, limit: Duration) -> bool {
    u128::from(now().saturating_sub(since)) > limit.as_millis()
}
