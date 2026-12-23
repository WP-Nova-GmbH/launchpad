//! What a Launchpad server, its apps and the relay say to each other.
//!
//! This page is about messages between an app and a server. How the apps of one organization keep
//! their settings in sync is in [`organization`].
//!
//! The relay brings an app and a server together when the server has no open ports. Both dial
//! out to the relay and keep a WebSocket open:
//!
//! - **The server** asks for a challenge at [`CHALLENGE_PATH`], signs it ([`authorize`]) and
//!   connects to [`Role::Server`]'s path with the result in the `Authorization` header. This one
//!   socket then carries every app, each message marked with its [`ConnectionId`]. See
//!   [`ToServer`] and [`ToRelay`].
//! - **An app** connects to [`Role::App`]'s path. Every binary message it sends or receives is a
//!   payload, with nothing added.
//!
//! Both sides send the text message [`PING`] every [`PING_INTERVAL`] and get [`PONG`] back. It
//! comes from the relay and does not mean that the other side is there. Text messages are used for
//! nothing else.
//!
//! The relay leaves three things to the server and the apps:
//!
//! - **Who may use a Launchpad.** Anyone who knows its ID can connect as an app. The server checks
//!   each one and says [`ToRelay::Accept`] or [`ToRelay::Close`]. Until it does, the app can send
//!   very little and has to make way for others.
//! - **Secrecy.** The relay passes payloads on as they are, so app and server have to encrypt what
//!   they send each other.
//! - **Pace.** An app that takes in messages more slowly than the server sends them, or the other
//!   way round, loses its connection once about [`MAX_QUEUED`] is waiting, or less if much is
//!   waiting for others. Wait for the other side to confirm before sending more than a megabyte.

mod frame;
mod identity;
pub mod organization;

use std::time::Duration;

pub use frame::{ConnectionId, FrameError, ToRelay, ToServer};
pub use identity::{
    ImplausibleChallenge, InvalidLaunchpadId, LaunchpadId, SigningKey, answered_challenge,
    authorize,
};

/// Where a server gets the challenge it has to sign.
pub const CHALLENGE_PATH: &str = "/v1/challenge";
/// How long a signed challenge is good for.
pub const CHALLENGE_LIFETIME: Duration = Duration::from_secs(60);

/// Sent as text to keep a connection alive.
pub const PING: &str = "ping";
/// The relay's answer to [`PING`].
pub const PONG: &str = "pong";
/// How often both sides send [`PING`].
pub const PING_INTERVAL: Duration = Duration::from_secs(30);
/// How long the relay believes in a connection it hears nothing from.
pub const SILENCE_LIMIT: Duration = Duration::from_secs(90);

/// The largest payload in one message. Send anything larger in pieces.
pub const MAX_PAYLOAD: usize = 1024 * 1024;
/// How much can wait for a receiver that is slower than the sender. All apps share this on the way
/// to their server.
pub const MAX_QUEUED: usize = 4 * 1024 * 1024;

/// How many accepted apps a Launchpad can have connected.
pub const MAX_APPS: usize = 256;
/// How many apps can wait to be accepted. After that, each new one takes the place of the oldest.
pub const MAX_WAITING: usize = 64;
/// How long an app can wait to be accepted. After that, it is gone as soon as another connects.
pub const WAITING_LIMIT: Duration = Duration::from_secs(30);
/// How much an app can send before it is accepted. Each message counts as 1 KiB or more.
pub const MAX_WAITING_PAYLOAD: usize = 64 * 1024;

/// Who is connecting.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    Server,
    App,
}

impl Role {
    /// The path on the relay to connect to.
    pub fn path(self, launchpad: &LaunchpadId) -> String {
        let role = match self {
            Self::Server => "server",
            Self::App => "app",
        };
        format!("/v1/{launchpad}/{role}")
    }

    /// Reads a path made by [`Role::path`].
    pub fn from_path(path: &str) -> Option<(LaunchpadId, Self)> {
        let (launchpad, role) = path.strip_prefix("/v1/")?.split_once('/')?;
        let role = match role {
            "server" => Self::Server,
            "app" => Self::App,
            _ => return None,
        };
        Some((launchpad.parse().ok()?, role))
    }
}

/// Why the relay closed a connection, as a WebSocket close code.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u16)]
pub enum CloseReason {
    /// To an app: the Launchpad is not connected, or its connection ended. Try again later.
    Offline = 4000,
    /// To an app: the Launchpad's server ended this connection.
    Refused = 4001,
    /// To an app: the server did not accept it in time, or it sent too much before that.
    NotAccepted = 4002,
    /// To an app: too many apps are connected. Try again later.
    Full = 4003,
    /// To an app: too much was waiting, for it or for the server. See [`MAX_QUEUED`].
    TooFast = 4004,
    /// To a server: another server connected with the same key. Do not reconnect by yourself, or
    /// the two will keep pushing each other out.
    Replaced = 4005,
    /// To either: nothing was heard for [`SILENCE_LIMIT`].
    Silent = 4006,
    /// To either: the message makes no sense in this protocol.
    Malformed = 4007,
    /// To either: the payload was larger than [`MAX_PAYLOAD`].
    TooLarge = 4008,
    /// To an app that syncs settings: its sign-in was checked too long ago. Connect again.
    Expired = 4009,
}

impl CloseReason {
    pub fn code(self) -> u16 {
        self as u16
    }

    pub fn from_code(code: u16) -> Option<Self> {
        [
            Self::Offline,
            Self::Refused,
            Self::NotAccepted,
            Self::Full,
            Self::TooFast,
            Self::Replaced,
            Self::Silent,
            Self::Malformed,
            Self::TooLarge,
            Self::Expired,
        ]
        .into_iter()
        .find(|reason| reason.code() == code)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_lead_back_to_the_same_launchpad_and_role() {
        let launchpad = LaunchpadId::from(&SigningKey::from_bytes(&[7; 32]));
        for role in [Role::Server, Role::App] {
            assert_eq!(
                Role::from_path(&role.path(&launchpad)),
                Some((launchpad, role))
            );
        }
    }

    #[test]
    fn other_paths_are_refused() {
        let launchpad = LaunchpadId::from(&SigningKey::from_bytes(&[7; 32]));
        for path in [
            "/".to_owned(),
            CHALLENGE_PATH.to_owned(),
            "/v1//app".to_owned(),
            format!("/v1/{launchpad}"),
            format!("/v1/{launchpad}/admin"),
            format!("/v1/{launchpad}/app/"),
            format!("/v2/{launchpad}/app"),
        ] {
            assert_eq!(Role::from_path(&path), None, "{path}");
        }
    }

    #[test]
    fn close_codes_lead_back_to_their_reason() {
        for code in 4000..=4009 {
            assert_eq!(
                CloseReason::from_code(code).map(CloseReason::code),
                Some(code)
            );
        }
        assert_eq!(CloseReason::from_code(1000), None);
        assert_eq!(CloseReason::from_code(4010), None);
    }
}
