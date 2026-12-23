//! The binary messages between a server and the relay.
//!
//! Each starts with one byte for its kind. Payloads run to the end of the message.

use std::fmt;

use serde::{Deserialize, Serialize};

use crate::{Challenge, Signature};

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
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ToServer<'a> {
    /// Sign this to prove who you are.
    Challenge(Challenge),
    /// You are connected, and apps can reach you now.
    Ready,
    /// An app connected.
    Opened(ConnectionId),
    /// An app sent this.
    Message(ConnectionId, &'a [u8]),
    /// An app is gone. Not sent for connections the server closed itself.
    Closed(ConnectionId),
}

/// From a server to the relay.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ToRelay<'a> {
    /// The signed challenge.
    Answer(Signature),
    /// Pass this to an app. Dropped if the app is already gone.
    Message(ConnectionId, &'a [u8]),
    /// End an app's connection.
    Close(ConnectionId),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
#[error("this is not a relay message")]
pub struct FrameError;

const CHALLENGE: u8 = 1;
const READY: u8 = 2;
const OPENED: u8 = 3;
const MESSAGE: u8 = 4;
const CLOSED: u8 = 5;
const ANSWER: u8 = 6;

impl<'a> ToServer<'a> {
    pub fn encode(&self) -> Vec<u8> {
        match self {
            Self::Challenge(challenge) => frame(CHALLENGE, challenge, &[]),
            Self::Ready => frame(READY, &[], &[]),
            Self::Opened(app) => frame(OPENED, &app.0.to_be_bytes(), &[]),
            Self::Message(app, payload) => frame(MESSAGE, &app.0.to_be_bytes(), payload),
            Self::Closed(app) => frame(CLOSED, &app.0.to_be_bytes(), &[]),
        }
    }

    pub fn decode(bytes: &'a [u8]) -> Result<Self, FrameError> {
        match bytes.split_first().ok_or(FrameError)? {
            (&CHALLENGE, rest) => Ok(Self::Challenge(exactly(rest)?)),
            (&READY, []) => Ok(Self::Ready),
            (&OPENED, rest) => Ok(Self::Opened(connection(rest)?)),
            (&MESSAGE, rest) => message(rest).map(|(app, payload)| Self::Message(app, payload)),
            (&CLOSED, rest) => Ok(Self::Closed(connection(rest)?)),
            _ => Err(FrameError),
        }
    }
}

impl<'a> ToRelay<'a> {
    pub fn encode(&self) -> Vec<u8> {
        match self {
            Self::Answer(signature) => frame(ANSWER, &signature.to_bytes(), &[]),
            Self::Message(app, payload) => frame(MESSAGE, &app.0.to_be_bytes(), payload),
            Self::Close(app) => frame(CLOSED, &app.0.to_be_bytes(), &[]),
        }
    }

    pub fn decode(bytes: &'a [u8]) -> Result<Self, FrameError> {
        match bytes.split_first().ok_or(FrameError)? {
            (&ANSWER, rest) => Ok(Self::Answer(Signature::from_bytes(&exactly(rest)?))),
            (&MESSAGE, rest) => message(rest).map(|(app, payload)| Self::Message(app, payload)),
            (&CLOSED, rest) => Ok(Self::Close(connection(rest)?)),
            _ => Err(FrameError),
        }
    }
}

fn frame(kind: u8, head: &[u8], payload: &[u8]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(1 + head.len() + payload.len());
    bytes.push(kind);
    bytes.extend_from_slice(head);
    bytes.extend_from_slice(payload);
    bytes
}

fn exactly<const N: usize>(bytes: &[u8]) -> Result<[u8; N], FrameError> {
    bytes.try_into().map_err(|_| FrameError)
}

fn connection(bytes: &[u8]) -> Result<ConnectionId, FrameError> {
    Ok(ConnectionId(u32::from_be_bytes(exactly(bytes)?)))
}

fn message(bytes: &[u8]) -> Result<(ConnectionId, &[u8]), FrameError> {
    let (app, payload) = bytes.split_at_checked(4).ok_or(FrameError)?;
    Ok((connection(app)?, payload))
}

#[cfg(test)]
mod tests {
    use super::*;

    const APP: ConnectionId = ConnectionId(0x0102_0304);

    #[test]
    fn messages_to_a_server_read_back_the_same() {
        for message in [
            ToServer::Challenge([9; 32]),
            ToServer::Ready,
            ToServer::Opened(APP),
            ToServer::Message(APP, b"hello"),
            ToServer::Message(APP, b""),
            ToServer::Closed(APP),
        ] {
            assert_eq!(ToServer::decode(&message.encode()), Ok(message));
        }
    }

    #[test]
    fn messages_to_the_relay_read_back_the_same() {
        for message in [
            ToRelay::Answer(Signature::from_bytes(&[5; 64])),
            ToRelay::Message(APP, b"hello"),
            ToRelay::Message(APP, b""),
            ToRelay::Close(APP),
        ] {
            assert_eq!(ToRelay::decode(&message.encode()), Ok(message));
        }
    }

    /// Servers update on their own schedule, so these bytes must stay as they are.
    #[test]
    fn the_bytes_on_the_wire_do_not_change() {
        assert_eq!(ToServer::Ready.encode(), [2]);
        assert_eq!(ToServer::Opened(APP).encode(), [3, 1, 2, 3, 4]);
        assert_eq!(
            ToServer::Message(APP, b"hi").encode(),
            [4, 1, 2, 3, 4, b'h', b'i']
        );
        assert_eq!(ToServer::Closed(APP).encode(), [5, 1, 2, 3, 4]);
        assert_eq!(
            ToRelay::Message(APP, b"hi").encode(),
            [4, 1, 2, 3, 4, b'h', b'i']
        );
        assert_eq!(ToRelay::Close(APP).encode(), [5, 1, 2, 3, 4]);
    }

    #[test]
    fn broken_messages_are_refused() {
        for bytes in [
            &[][..],
            &[0],
            &[READY, 0],
            &[OPENED, 1, 2, 3],
            &[OPENED, 1, 2, 3, 4, 5],
            &[MESSAGE, 1, 2, 3],
            &[CHALLENGE, 1],
            &[ANSWER, 1],
        ] {
            assert_eq!(ToServer::decode(bytes), Err(FrameError), "{bytes:?}");
            assert_eq!(ToRelay::decode(bytes), Err(FrameError), "{bytes:?}");
        }
    }
}
