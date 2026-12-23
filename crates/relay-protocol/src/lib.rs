//! What a Launchpad server, its apps and the relay say to each other.
//!
//! The relay brings an app and a server together when the server has no open ports. Both dial
//! out to the relay and keep a WebSocket open:
//!
//! - **The server** connects to [`Role::Server`]'s path. The relay sends a
//!   [`ToServer::Challenge`], the server signs it with its key ([`answer_challenge`]), and the
//!   relay says [`ToServer::Ready`]. From then on this one socket carries every app, each message
//!   marked with its [`ConnectionId`].
//! - **An app** connects to [`Role::App`]'s path. Every binary message it sends or receives is a
//!   payload, with nothing added.
//!
//! The relay leaves three things to the server and the apps:
//!
//! - **Who may use a Launchpad.** Anyone who knows its ID can connect as an app. The server has to
//!   check each one, and close those that do not prove themselves soon, because they count towards
//!   [`MAX_APPS`].
//! - **Secrecy.** The relay passes payloads on as they are, so app and server have to encrypt what
//!   they send each other.
//! - **Pace.** The relay does not slow down a fast sender. Wait for the other side to confirm
//!   before sending more than a few megabytes.
//!
//! Both sides send the text message [`PING`] every [`PING_INTERVAL`] and get [`PONG`] back. Text
//! messages are used for nothing else.

mod frame;
mod identity;

use std::time::Duration;

pub use frame::{ConnectionId, FrameError, ToRelay, ToServer};
pub use identity::{
    Challenge, InvalidLaunchpadId, LaunchpadId, Signature, SigningKey, answer_challenge,
};

/// Sent as text to keep a connection alive.
pub const PING: &str = "ping";
/// The relay's answer to [`PING`].
pub const PONG: &str = "pong";
/// How often both sides send [`PING`].
pub const PING_INTERVAL: Duration = Duration::from_secs(30);
/// How long the relay believes in a connection it hears nothing from.
pub const SILENCE_LIMIT: Duration = Duration::from_secs(90);
/// How long a server has to answer its challenge.
pub const ANSWER_LIMIT: Duration = Duration::from_secs(10);
/// The largest payload in one message. Send anything larger in pieces.
pub const MAX_PAYLOAD: usize = 1024 * 1024;
/// How many apps can be connected to one Launchpad at a time.
pub const MAX_APPS: usize = 256;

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
    /// To an app: too many apps are connected. Try again later.
    Full = 4002,
    /// To a server: another server connected with the same key. Do not reconnect by yourself, or
    /// the two will keep pushing each other out.
    Replaced = 4003,
    /// To a server: the answer to the challenge was wrong or came too late.
    Unproven = 4004,
    /// To either: nothing was heard for [`SILENCE_LIMIT`].
    Silent = 4005,
    /// To either: the message makes no sense in this protocol.
    Malformed = 4006,
    /// To either: the message was larger than [`MAX_PAYLOAD`] allows.
    TooLarge = 4007,
}

impl CloseReason {
    pub fn code(self) -> u16 {
        self as u16
    }

    pub fn from_code(code: u16) -> Option<Self> {
        [
            Self::Offline,
            Self::Refused,
            Self::Full,
            Self::Replaced,
            Self::Unproven,
            Self::Silent,
            Self::Malformed,
            Self::TooLarge,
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
        for code in 4000..=4007 {
            assert_eq!(
                CloseReason::from_code(code).map(CloseReason::code),
                Some(code)
            );
        }
        assert_eq!(CloseReason::from_code(1000), None);
        assert_eq!(CloseReason::from_code(4008), None);
    }
}
