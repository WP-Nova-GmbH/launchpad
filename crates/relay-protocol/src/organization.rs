//! How the apps of an organization keep its settings in sync.
//!
//! An app learns from [`SIGN_IN_PATH`] where people sign in, and connects to
//! [`ORGANIZATION_PATH`] with the access token it got there (`Authorization: Bearer …`) and its
//! [`DEVICE_HEADER`]. The relay finds the person's organization, or makes one, and says
//! [`Update::Welcome`]. From then on the app sends a [`Change`] for everything the person sets and
//! gets an [`Update`] for everything anyone sets. All of them are JSON in text messages.
//!
//! Every app sees the changes in the same order, and the last one to a setting counts. An app that
//! was offline sends what it still has after the next welcome. Changes are numbered, so it can send
//! one again without knowing whether the relay already has it.
//!
//! Unlike everything else that passes through it, the relay can read and keeps the settings. Keys,
//! passwords and anything else that is secret belong on the Launchpad server.

use std::{collections::BTreeMap, fmt, str::FromStr};

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Where an app gets the [`SignIn`]. Answers 404 if the relay is not set up for it.
pub const SIGN_IN_PATH: &str = "/v1/sign-in";
/// Where an app connects to the organization of the person who signed in.
pub const ORGANIZATION_PATH: &str = "/v1/organization";
/// The header with 8 to 64 letters and digits that an app chose at random and keeps. The numbers
/// in its [`Change`]s count for this device.
pub const DEVICE_HEADER: &str = "Launchpad-Device";

/// The largest value of a setting, as JSON.
pub const MAX_VALUE: usize = 64 * 1024;
/// How much all settings of an organization can take up. Each counts [`SETTING_OVERHEAD`] more
/// than its key and value.
pub const MAX_SETTINGS: usize = 1024 * 1024;
pub const SETTING_OVERHEAD: usize = 64;

/// The sign-in service, which speaks OAuth 2 with PKCE.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SignIn {
    /// Its address. More about it is at `/.well-known/oauth-authorization-server`.
    pub issuer: String,
    pub client_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Organization {
    pub id: String,
    /// What the sign-in service calls it. The setting `organization/name` goes first.
    pub name: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Person {
    pub id: String,
    pub name: String,
}

/// The name of a setting: up to 128 letters, digits, `-` and `_`, in parts divided by `/`.
///
/// Only the person themselves can change what starts with `people/<their ID>/`.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct Key(String);

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
#[error("this is not the name of a setting")]
pub struct InvalidKey;

impl Key {
    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// The ID of the only person who can change this setting, if there is one.
    pub fn owner(&self) -> Option<&str> {
        let rest = self.0.strip_prefix("people/")?;
        Some(rest.split_once('/').map_or(rest, |(owner, _)| owner))
    }
}

impl FromStr for Key {
    type Err = InvalidKey;

    fn from_str(text: &str) -> Result<Self, InvalidKey> {
        text.to_owned().try_into()
    }
}

impl TryFrom<String> for Key {
    type Error = InvalidKey;

    fn try_from(text: String) -> Result<Self, InvalidKey> {
        let is_part = |part: &str| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte))
        };
        if text.len() <= 128 && text.split('/').all(is_part) {
            Ok(Self(text))
        } else {
            Err(InvalidKey)
        }
    }
}

impl From<Key> for String {
    fn from(key: Key) -> Self {
        key.0
    }
}

impl fmt::Display for Key {
    fn fmt(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str(&self.0)
    }
}

pub type Settings = BTreeMap<Key, Value>;

/// What an app sends.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Change {
    /// Larger than in every change this device made before.
    pub number: u64,
    pub key: Key,
    /// Nothing removes the setting.
    pub value: Option<Value>,
}

/// What an app receives.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum Update {
    /// The first message on every connection.
    Welcome {
        organization: Organization,
        person: Person,
        settings: Settings,
        /// The relay has dealt with this device's changes up to this number.
        applied: u64,
    },
    Changed {
        key: Key,
        value: Option<Value>,
        /// For the device that made the change.
        number: Option<u64>,
    },
    /// This device's change does not count.
    Refused { number: u64, reason: Refusal },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Refusal {
    /// The value is larger than [`MAX_VALUE`], or all settings together than [`MAX_SETTINGS`].
    TooLarge,
    /// It is another person's setting.
    NotYours,
}

/// Whether this can be in the [`DEVICE_HEADER`].
pub fn is_device(text: &str) -> bool {
    (8..=64).contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn keys_have_parts_of_letters_digits_and_dashes() {
        for right in ["name", "projects/7kq2", "people/user_2abC/theme", "a-b/c_d"] {
            assert_eq!(right.parse::<Key>().map(String::from), Ok(right.to_owned()));
        }
        let long = "x".repeat(129);
        for wrong in ["", "/", "a/", "/a", "a//b", "a b", "ä", "a.b", &long] {
            assert_eq!(wrong.parse::<Key>(), Err(InvalidKey), "{wrong}");
        }
    }

    #[test]
    fn personal_settings_have_an_owner() {
        let owner = |key: &str| {
            let key: Key = key.parse().expect("the key is right");
            key.owner().map(str::to_owned)
        };
        assert_eq!(owner("people/user_1/theme").as_deref(), Some("user_1"));
        assert_eq!(owner("people/user_1").as_deref(), Some("user_1"));
        assert_eq!(owner("people"), None);
        assert_eq!(owner("projects/people/user_1"), None);
    }

    #[test]
    fn a_wrong_key_makes_the_whole_message_wrong() {
        let change = |key: &str| json!({ "number": 1, "key": key, "value": null });
        assert!(serde_json::from_value::<Change>(change("a/b")).is_ok());
        assert!(serde_json::from_value::<Change>(change("a b")).is_err());
    }
}
