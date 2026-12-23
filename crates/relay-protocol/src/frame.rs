//! The binary messages between a server and the relay.
//!
//! Each is one byte for its kind, four for the app's [`ConnectionId`], and then the payload.

use std::fmt;

use serde::{Deserialize, Serialize};

/// One app's connection, for as long as it lasts. The relay picks it at random.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct ConnectionId(pub u32);

impl fmt::Display for ConnectionId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

/// From the relay to a server.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ToServer<'a> {
    /// An app connected. Check who it is, then accept or close it.
    Opened(ConnectionId),
    /// An app sent this.
    Message(ConnectionId, &'a [u8]),
    /// An app is gone. Not sent for connections the server closed itself.
    Closed(ConnectionId),
}

/// From a server to the relay. What it says about an app that is already gone is dropped.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ToRelay<'a> {
    /// This app has proven who it is and may stay.
    Accept(ConnectionId),
    /// Pass this to an app.
    Message(ConnectionId, &'a [u8]),
    /// End an app's connection.
    Close(ConnectionId),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
#[error("this is not a relay message")]
pub struct FrameError;

const OPENED: u8 = 1;
const MESSAGE: u8 = 2;
const CLOSED: u8 = 3;
const ACCEPT: u8 = 4;

impl<'a> ToServer<'a> {
    pub fn encode(self) -> Vec<u8> {
        match self {
            Self::Opened(app) => frame(OPENED, app, &[]),
            Self::Message(app, payload) => frame(MESSAGE, app, payload),
            Self::Closed(app) => frame(CLOSED, app, &[]),
        }
    }

    pub fn decode(bytes: &'a [u8]) -> Result<Self, FrameError> {
        match parts(bytes)? {
            (OPENED, app, []) => Ok(Self::Opened(app)),
            (MESSAGE, app, payload) => Ok(Self::Message(app, payload)),
            (CLOSED, app, []) => Ok(Self::Closed(app)),
            _ => Err(FrameError),
        }
    }
}

impl<'a> ToRelay<'a> {
    pub fn encode(self) -> Vec<u8> {
        match self {
            Self::Accept(app) => frame(ACCEPT, app, &[]),
            Self::Message(app, payload) => frame(MESSAGE, app, payload),
            Self::Close(app) => frame(CLOSED, app, &[]),
        }
    }

    pub fn decode(bytes: &'a [u8]) -> Result<Self, FrameError> {
        match parts(bytes)? {
            (ACCEPT, app, []) => Ok(Self::Accept(app)),
            (MESSAGE, app, payload) => Ok(Self::Message(app, payload)),
            (CLOSED, app, []) => Ok(Self::Close(app)),
            _ => Err(FrameError),
        }
    }
}

fn frame(kind: u8, app: ConnectionId, payload: &[u8]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(5 + payload.len());
    bytes.push(kind);
    bytes.extend_from_slice(&app.0.to_be_bytes());
    bytes.extend_from_slice(payload);
    bytes
}

fn parts(bytes: &[u8]) -> Result<(u8, ConnectionId, &[u8]), FrameError> {
    let (&[kind, a, b, c, d], payload) = bytes.split_first_chunk().ok_or(FrameError)?;
    let app = ConnectionId(u32::from_be_bytes([a, b, c, d]));
    Ok((kind, app, payload))
}

#[cfg(test)]
mod tests {
    use super::*;

    const APP: ConnectionId = ConnectionId(0x0102_0304);

    /// Servers update on their own schedule, so these bytes must stay as they are.
    #[test]
    fn messages_have_fixed_bytes_and_read_back_the_same() {
        for (message, bytes) in [
            (ToServer::Opened(APP), &[1, 1, 2, 3, 4][..]),
            (ToServer::Message(APP, b"hi"), &[2, 1, 2, 3, 4, b'h', b'i']),
            (ToServer::Message(APP, b""), &[2, 1, 2, 3, 4]),
            (ToServer::Closed(APP), &[3, 1, 2, 3, 4]),
        ] {
            assert_eq!(message.encode(), bytes);
            assert_eq!(ToServer::decode(bytes), Ok(message));
        }
        for (message, bytes) in [
            (ToRelay::Accept(APP), &[4, 1, 2, 3, 4][..]),
            (ToRelay::Message(APP, b"hi"), &[2, 1, 2, 3, 4, b'h', b'i']),
            (ToRelay::Message(APP, b""), &[2, 1, 2, 3, 4]),
            (ToRelay::Close(APP), &[3, 1, 2, 3, 4]),
        ] {
            assert_eq!(message.encode(), bytes);
            assert_eq!(ToRelay::decode(bytes), Ok(message));
        }
    }

    #[test]
    fn broken_messages_are_refused() {
        for bytes in [
            &[][..],
            &[OPENED],
            &[MESSAGE, 1, 2, 3],
            &[CLOSED, 1, 2, 3, 4, 5],
            &[0, 1, 2, 3, 4],
        ] {
            assert_eq!(ToServer::decode(bytes), Err(FrameError), "{bytes:?}");
            assert_eq!(ToRelay::decode(bytes), Err(FrameError), "{bytes:?}");
        }
        assert_eq!(ToServer::decode(&[ACCEPT, 1, 2, 3, 4]), Err(FrameError));
        assert_eq!(ToRelay::decode(&[OPENED, 1, 2, 3, 4]), Err(FrameError));
    }
}
