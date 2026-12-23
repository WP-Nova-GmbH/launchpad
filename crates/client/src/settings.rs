//! What the settings mean. No secrets: the relay can read them.

use relay_protocol::organization::{InvalidKey, Key, Organization, Person, Settings};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::{Client, random_id};

/// The organization that is open, with all its settings.
#[derive(Clone, Debug, PartialEq)]
pub struct Workspace {
    pub organization: Organization,
    pub person: Person,
    /// With the changes made on this computer.
    pub settings: Settings,
    /// How many of those changes the relay does not have yet.
    pub unsynced: usize,
    /// Whether changes come and go right now.
    pub connected: bool,
}

/// Something that is built with Launchpad.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Project {
    /// Not part of the value, but of the name of the setting.
    #[serde(skip)]
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub color: Color,
    /// Where its code is, such as `github.com/acme/portal`.
    #[serde(default)]
    pub repository: String,
    /// What a later version of Launchpad added. Kept, so that we don't remove it.
    #[serde(flatten)]
    pub other: Map<String, Value>,
}

/// The colour of a project's little square.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Color {
    #[default]
    Teal,
    Violet,
    Rose,
    Brown,
    Olive,
    #[serde(other)]
    Slate,
}

/// Which look someone likes.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Appearance {
    Dark,
    /// The same as the rest of the computer.
    System,
    #[default]
    #[serde(other)]
    Light,
}

const ORGANIZATION_NAME: &str = "organization/name";
const PROJECTS: &str = "projects/";

impl Color {
    pub const ALL: [Self; 6] = [
        Self::Teal,
        Self::Violet,
        Self::Rose,
        Self::Brown,
        Self::Olive,
        Self::Slate,
    ];
}

impl Project {
    /// A project that is not there yet.
    pub fn new(name: String, color: Color, repository: &str) -> Self {
        Self {
            id: random_id::<10>(),
            name,
            color,
            repository: short_address(repository),
            other: Map::new(),
        }
    }
}

/// Where a repository is, without what differs between the ways to get there. The address that
/// someone pastes can have a password in it, and that must not go to the relay.
pub fn short_address(repository: &str) -> String {
    let address = repository.trim();
    let address = address.split_once("://").map_or(address, |(_, rest)| rest);
    let address = address.split(['?', '#']).next().unwrap_or_default();
    let (host, path) = address.split_once('/').unwrap_or((address, ""));
    let host = host.rsplit_once('@').map_or(host, |(_, host)| host);
    // As in `git@github.com:acme/portal`.
    let host = host.replacen(':', "/", 1);
    let address = format!("{host}/{path}");
    let address = address.trim_end_matches('/');
    address.trim_end_matches(".git").to_owned()
}

impl Workspace {
    pub fn name(&self) -> &str {
        let name = self.get(ORGANIZATION_NAME).and_then(Value::as_str);
        name.unwrap_or(&self.organization.name)
    }

    /// All projects by name.
    pub fn projects(&self) -> Vec<Project> {
        let mut projects: Vec<_> = self
            .settings
            .iter()
            .filter_map(|(key, value)| {
                let id = key.as_str().strip_prefix(PROJECTS)?;
                let project = Project::deserialize(value).ok()?;
                Some(Project {
                    id: id.to_owned(),
                    ..project
                })
            })
            .collect();
        projects.sort_by_cached_key(|project| (project.name.to_lowercase(), project.id.clone()));
        projects
    }

    pub fn appearance(&self) -> Appearance {
        appearance_key(&self.person)
            .ok()
            .and_then(|key| self.settings.get(&key))
            .and_then(|value| Appearance::deserialize(value).ok())
            .unwrap_or_default()
    }

    fn get(&self, key: &str) -> Option<&Value> {
        self.settings.get(&key.parse().ok()?)
    }
}

impl Client {
    /// Without a name, the organization has the one from the sign-in service.
    pub fn rename_organization(&self, name: &str) {
        let name = name.trim();
        let name = (!name.is_empty()).then(|| Value::from(name));
        self.put(ORGANIZATION_NAME.parse(), name);
    }

    /// Adds a project or changes it.
    pub fn save_project(&self, project: &Project) {
        if let Ok(value) = serde_json::to_value(project) {
            self.put(project_key(&project.id), Some(value));
        }
    }

    pub fn remove_project(&self, id: &str) {
        self.put(project_key(id), None);
    }

    /// For the person who is signed in, on all their devices.
    pub fn choose_appearance(&self, person: &Person, appearance: Appearance) {
        let value = match appearance {
            Appearance::Light => None,
            chosen => serde_json::to_value(chosen).ok(),
        };
        self.put(appearance_key(person), value);
    }

    fn put(&self, key: Result<Key, InvalidKey>, value: Option<Value>) {
        // The parts we did not choose ourselves come from other keys, so they fit.
        if let Ok(key) = key {
            self.set(key, value);
        }
    }
}

fn project_key(id: &str) -> Result<Key, InvalidKey> {
    format!("{PROJECTS}{id}").parse()
}

fn appearance_key(person: &Person) -> Result<Key, InvalidKey> {
    format!("people/{}/appearance", person.id).parse()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn workspace(settings: Value) -> Workspace {
        Workspace {
            organization: Organization {
                id: "org_1".to_owned(),
                name: "Ada's organization".to_owned(),
            },
            person: Person {
                id: "user_1".to_owned(),
                name: "Ada".to_owned(),
            },
            settings: serde_json::from_value(settings).expect("the settings are right"),
            unsynced: 0,
            connected: true,
        }
    }

    #[test]
    fn settings_that_make_no_sense_are_left_out() {
        let workspace = workspace(json!({
            "organization/name": 5,
            "people/user_1/appearance": ["dark"],
            "people/user_2/appearance": "dark",
            "projects/a": { "name": "zebra", "color": "ultraviolet" },
            "projects/b": { "color": "teal" },
            "projects/c": { "name": "Apple", "color": "rose", "repository": "x/y" },
        }));
        assert_eq!(workspace.name(), "Ada's organization");
        assert_eq!(workspace.appearance(), Appearance::Light);
        let projects = workspace.projects();
        let shown: Vec<_> = projects
            .iter()
            .map(|project| (project.id.as_str(), project.name.as_str(), project.color))
            .collect();
        assert_eq!(
            shown,
            [("c", "Apple", Color::Rose), ("a", "zebra", Color::Slate)]
        );
    }

    #[test]
    fn what_a_later_version_added_stays() {
        let stored = json!({
            "name": "Portal", "color": "teal", "repository": "", "workflow": { "steps": 3 }
        });
        let workspace = workspace(json!({ "projects/a": stored }));
        let projects = workspace.projects();
        assert_eq!(
            serde_json::to_value(&projects[0]).expect("it can be written"),
            stored
        );
    }

    #[test]
    fn repositories_have_short_addresses_without_passwords() {
        for (typed, short) in [
            (
                "https://github.com/acme/portal.git",
                "github.com/acme/portal",
            ),
            (" github.com/acme/portal/ ", "github.com/acme/portal"),
            ("git@github.com:acme/portal.git", "github.com/acme/portal"),
            ("ssh://git@github.com/acme/portal", "github.com/acme/portal"),
            (
                "https://ada:secret@example.com/acme/portal?token=secret#secret",
                "example.com/acme/portal",
            ),
            ("https://ada:sec@ret@example.com/x", "example.com/x"),
            ("acme/portal", "acme/portal"),
            ("portal", "portal"),
            ("", ""),
        ] {
            assert_eq!(short_address(typed), short, "{typed}");
        }
    }

    #[test]
    fn choices_are_read_as_they_were_made() {
        for appearance in [Appearance::Light, Appearance::Dark, Appearance::System] {
            let workspace = workspace(json!({ "people/user_1/appearance": appearance }));
            assert_eq!(workspace.appearance(), appearance);
        }
        for color in Color::ALL {
            let value = serde_json::to_value(color).expect("it can be written");
            assert_eq!(Color::deserialize(value).ok(), Some(color));
        }
    }
}
