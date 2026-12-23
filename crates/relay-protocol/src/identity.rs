//! Who a Launchpad is, and how its server proves it.

use std::{fmt, str::FromStr};

use data_encoding::BASE32_NOPAD_NOCASE;
pub use ed25519_dalek::{Signature, SigningKey};
use ed25519_dalek::{Signer, VerifyingKey};
use serde::{Deserialize, Serialize};

/// The random bytes a server signs to prove who it is.
pub type Challenge = [u8; 32];

/// The name of a Launchpad on the relay: the public half of its server's key.
///
/// The server makes the key itself, so there is nothing to register and nobody can claim a
/// Launchpad that is not theirs. Written as 52 lowercase letters and digits, which fits in a
/// link, a QR code and a host name.
#[derive(Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct LaunchpadId(VerifyingKey);

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
#[error("this is not a Launchpad ID")]
pub struct InvalidLaunchpadId;

impl LaunchpadId {
    /// Whether `answer` was made by this Launchpad for this challenge, on the relay at `host`.
    pub fn proves(&self, host: &str, challenge: &Challenge, answer: &Signature) -> bool {
        self.0
            .verify_strict(&statement(self, host, challenge), answer)
            .is_ok()
    }
}

/// Answers the relay's challenge. `host` is the relay's address as the server dialled it, with the
/// port if it is not the usual one.
pub fn answer_challenge(key: &SigningKey, host: &str, challenge: &Challenge) -> Signature {
    key.sign(&statement(&LaunchpadId::from(key), host, challenge))
}

/// Naming the relay keeps one relay from using a server's answer to pose as it on another.
fn statement(launchpad: &LaunchpadId, host: &str, challenge: &Challenge) -> Vec<u8> {
    let mut statement = b"launchpad relay v1: I am this server\0".to_vec();
    statement.extend_from_slice(launchpad.0.as_bytes());
    statement.extend_from_slice(challenge);
    statement.extend_from_slice(host.as_bytes());
    statement
}

impl From<&SigningKey> for LaunchpadId {
    fn from(key: &SigningKey) -> Self {
        Self(key.verifying_key())
    }
}

impl fmt::Display for LaunchpadId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(
            &BASE32_NOPAD_NOCASE
                .encode(self.0.as_bytes())
                .to_ascii_lowercase(),
        )
    }
}

impl fmt::Debug for LaunchpadId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "LaunchpadId({self})")
    }
}

impl FromStr for LaunchpadId {
    type Err = InvalidLaunchpadId;

    fn from_str(text: &str) -> Result<Self, Self::Err> {
        // Checked first so that a long path costs nothing.
        if text.len() != 52 {
            return Err(InvalidLaunchpadId);
        }
        let bytes = BASE32_NOPAD_NOCASE
            .decode(text.as_bytes())
            .map_err(|_| InvalidLaunchpadId)?;
        let bytes = bytes.try_into().map_err(|_| InvalidLaunchpadId)?;
        let key = VerifyingKey::from_bytes(&bytes).map_err(|_| InvalidLaunchpadId)?;
        let launchpad = Self(key);
        // One Launchpad has one spelling, because the relay finds it by its spelling.
        if key.is_weak() || launchpad.to_string() != text {
            return Err(InvalidLaunchpadId);
        }
        Ok(launchpad)
    }
}

impl TryFrom<String> for LaunchpadId {
    type Error = InvalidLaunchpadId;

    fn try_from(text: String) -> Result<Self, Self::Error> {
        text.parse()
    }
}

impl From<LaunchpadId> for String {
    fn from(launchpad: LaunchpadId) -> Self {
        launchpad.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOST: &str = "relay.example";
    const CHALLENGE: Challenge = [3; 32];

    fn key(seed: u8) -> SigningKey {
        SigningKey::from_bytes(&[seed; 32])
    }

    #[test]
    fn an_id_reads_back_the_same() {
        let id = LaunchpadId::from(&key(1));
        assert_eq!(id.to_string().len(), 52);
        assert_eq!(id.to_string().parse(), Ok(id));
    }

    #[test]
    fn an_id_has_only_one_spelling() {
        let id = LaunchpadId::from(&key(1)).to_string();
        let mut other_ending = id.clone();
        other_ending.pop();
        for wrong in [
            String::new(),
            id.to_uppercase(),
            format!("{id}a"),
            format!("{other_ending}b"),
            // The all-zero key, for which anyone can make signatures.
            "a".repeat(52),
        ] {
            assert_eq!(
                wrong.parse::<LaunchpadId>(),
                Err(InvalidLaunchpadId),
                "{wrong}"
            );
        }
    }

    #[test]
    fn only_the_right_key_host_and_challenge_prove_a_server() {
        let id = LaunchpadId::from(&key(1));
        let answer = answer_challenge(&key(1), HOST, &CHALLENGE);
        assert!(id.proves(HOST, &CHALLENGE, &answer));

        assert!(!id.proves("other.example", &CHALLENGE, &answer));
        assert!(!id.proves(HOST, &[4; 32], &answer));
        assert!(!id.proves(
            HOST,
            &CHALLENGE,
            &answer_challenge(&key(2), HOST, &CHALLENGE)
        ));
        assert!(!LaunchpadId::from(&key(2)).proves(HOST, &CHALLENGE, &answer));
    }
}
