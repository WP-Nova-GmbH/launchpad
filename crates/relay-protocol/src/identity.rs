//! Who a Launchpad is, and how its server proves it.

use std::{fmt, str::FromStr};

use data_encoding::BASE32_NOPAD_NOCASE;
pub use ed25519_dalek::SigningKey;
use ed25519_dalek::{Signature, Signer, VerifyingKey};

use crate::CHALLENGE_LIFETIME;

/// The name of a Launchpad on the relay: the public half of its server's key.
///
/// The server makes the key itself, so there is nothing to register and nobody can claim a
/// Launchpad that is not theirs. Written as 52 lowercase letters and digits, which fits in a
/// link, a QR code and a host name.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
pub struct LaunchpadId(VerifyingKey);

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
#[error("this is not a Launchpad ID")]
pub struct InvalidLaunchpadId;

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
#[error("the relay's clock and this machine's are more than a day apart")]
pub struct ImplausibleChallenge;

/// What a server puts in the `Authorization` header to connect.
///
/// `host` is the relay's address as the server dials it, with the port if it is not the usual one.
/// `challenge` is what the relay just answered at [`CHALLENGE_PATH`](crate::CHALLENGE_PATH): the
/// time on its clock, in milliseconds since 1970. `now` is the same on the server's own clock,
/// which can be hours off. It only keeps someone who poses as the relay from collecting signatures
/// for later.
pub fn authorize(
    key: &SigningKey,
    host: &str,
    challenge: u64,
    now: u64,
) -> Result<String, ImplausibleChallenge> {
    if now.abs_diff(challenge) > 24 * 60 * 60 * 1000 {
        return Err(ImplausibleChallenge);
    }
    let signature = key.sign(&statement(&LaunchpadId::from(key), host, challenge));
    let signature = BASE32_NOPAD_NOCASE.encode(&signature.to_bytes());
    Ok(format!("Launchpad {challenge}.{signature}"))
}

/// The challenge that an `Authorization` header answers. Says nothing about whether it is genuine.
pub fn answered_challenge(authorization: &str) -> Option<u64> {
    Some(parts(authorization)?.0)
}

fn parts(authorization: &str) -> Option<(u64, &str)> {
    let (challenge, signature) = authorization.strip_prefix("Launchpad ")?.split_once('.')?;
    Some((challenge.parse().ok()?, signature))
}

/// Naming the relay keeps one relay from using a server's signature to pose as it on another.
fn statement(launchpad: &LaunchpadId, host: &str, challenge: u64) -> Vec<u8> {
    let mut statement = b"launchpad relay v1: I am this server\0".to_vec();
    statement.extend_from_slice(launchpad.0.as_bytes());
    statement.extend_from_slice(&challenge.to_be_bytes());
    statement.extend_from_slice(host.to_ascii_lowercase().as_bytes());
    statement
}

impl LaunchpadId {
    /// Whether this Launchpad's server made `authorization` for the relay at `host`, a moment
    /// before `now`.
    pub fn authorized(&self, authorization: &str, host: &str, now: u64) -> bool {
        self.check(authorization, host, now).is_some()
    }

    fn check(&self, authorization: &str, host: &str, now: u64) -> Option<()> {
        let (challenge, signature) = parts(authorization)?;

        // In both directions, because the relay's machines do not agree to the millisecond.
        if u128::from(now.abs_diff(challenge)) > CHALLENGE_LIFETIME.as_millis() {
            return None;
        }
        let signature = BASE32_NOPAD_NOCASE.decode(signature.as_bytes()).ok()?;
        let signature = Signature::from_slice(&signature).ok()?;
        let statement = statement(self, host, challenge);
        self.0.verify_strict(&statement, &signature).ok()
    }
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

#[cfg(test)]
mod tests {
    use super::*;

    const HOST: &str = "relay.example";
    const NOW: u64 = 1_800_000_000_000;

    fn key(seed: u8) -> SigningKey {
        SigningKey::from_bytes(&[seed; 32])
    }

    fn sign(seed: u8, host: &str) -> String {
        authorize(&key(seed), host, NOW, NOW).expect("the challenge is plausible")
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
    fn a_server_can_prove_itself() {
        let id = LaunchpadId::from(&key(1));
        let authorization = sign(1, HOST);
        assert_eq!(answered_challenge(&authorization), Some(NOW));
        for now in [NOW - 60_000, NOW, NOW + 60_000] {
            assert!(id.authorized(&authorization, HOST, now));
        }
        // However the address was typed.
        assert!(id.authorized(&sign(1, "Relay.Example"), HOST, NOW));
    }

    #[test]
    fn nothing_else_proves_a_server() {
        let id = LaunchpadId::from(&key(1));
        let authorization = sign(1, HOST);

        assert!(!id.authorized(&authorization, "other.example", NOW));
        assert!(!id.authorized(&authorization, HOST, NOW + 60_001));
        assert!(!id.authorized(&authorization, HOST, NOW - 60_001));
        assert!(!id.authorized(&sign(2, HOST), HOST, NOW));
        assert!(!LaunchpadId::from(&key(2)).authorized(&authorization, HOST, NOW));

        let later = authorization.replace(&NOW.to_string(), &(NOW + 1).to_string());
        for wrong in ["", "Launchpad ", "Launchpad 1.", "Bearer 1.a", &later] {
            assert!(!id.authorized(wrong, HOST, NOW), "{wrong}");
        }
    }

    #[test]
    fn a_server_does_not_sign_for_another_day() {
        let day = 24 * 60 * 60 * 1000;
        for challenge in [NOW - day, NOW + day] {
            assert!(authorize(&key(1), HOST, challenge, NOW).is_ok());
        }
        for challenge in [0, NOW - day - 1, NOW + day + 1, u64::MAX] {
            assert_eq!(
                authorize(&key(1), HOST, challenge, NOW),
                Err(ImplausibleChallenge)
            );
        }
    }
}
