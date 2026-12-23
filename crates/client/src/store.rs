use std::{
    fs::{self, File, TryLockError},
    io::{self, Write},
    path::{Path, PathBuf},
};

use relay_protocol::organization::{Change, Key, Organization, Person, Settings};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tracing::warn;

use crate::{OpenError, Workspace, random_id};

/// This computer's copy of the settings, with the changes that the relay does not have yet.
pub struct Store {
    directory: PathBuf,
    data: Data,
    /// Keeps other clients out as long as it is open.
    _lock: File,
}

#[derive(Serialize, Deserialize)]
struct Data {
    /// Chosen at random. The relay counts our changes by it.
    device: String,
    /// The number of the last change we made.
    last: u64,
    open: Option<Open>,
}

#[derive(Serialize, Deserialize)]
struct Open {
    organization: Organization,
    person: Person,
    /// As the relay has them.
    settings: Settings,
    /// Changes that the relay has not confirmed, at most one for each setting.
    pending: Vec<Change>,
}

impl Store {
    pub fn open(directory: PathBuf) -> Result<Self, OpenError> {
        let wrong = |error| OpenError::Directory(directory.clone(), error);
        create_private(&directory).map_err(wrong)?;
        let lock = File::create(directory.join("lock")).map_err(wrong)?;
        lock.try_lock().map_err(|error| match error {
            TryLockError::WouldBlock => OpenError::AlreadyOpen,
            TryLockError::Error(error) => wrong(error),
        })?;
        let data = match fs::read(directory.join("settings.json")) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .inspect_err(|error| warn!("starting over, the settings are damaged: {error}"))
                .ok(),
            Err(error) if error.kind() == io::ErrorKind::NotFound => None,
            Err(error) => return Err(wrong(error)),
        };
        Ok(Self {
            directory,
            data: data.unwrap_or_else(Data::new),
            _lock: lock,
        })
    }

    pub fn device(&self) -> &str {
        &self.data.device
    }

    /// Writes everything to disk. Either all of it gets there or nothing.
    pub fn save(&self) -> io::Result<()> {
        let path = self.directory.join("settings.json");
        let new = path.with_extension("new");
        let mut file = File::create(&new)?;
        file.write_all(&serde_json::to_vec(&self.data)?)?;
        file.sync_all()?;
        fs::rename(new, path)
    }

    /// Forgets everything. The next person here counts as a new device.
    pub fn clear(&mut self) -> io::Result<()> {
        self.data = Data::new();
        match fs::remove_file(self.directory.join("settings.json")) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
            _ => Ok(()),
        }
    }

    pub fn workspace(&self, connected: bool) -> Option<Workspace> {
        let open = self.data.open.as_ref()?;
        let mut settings = open.settings.clone();
        for Change { key, value, .. } in &open.pending {
            apply(&mut settings, key.clone(), value.clone());
        }
        Some(Workspace {
            organization: open.organization.clone(),
            person: open.person.clone(),
            settings,
            unsynced: open.pending.len(),
            connected,
        })
    }

    /// Notes a change. Returns false if no organization is open.
    pub fn change(&mut self, key: Key, value: Option<Value>) -> bool {
        let Some(open) = &mut self.data.open else {
            return false;
        };
        self.data.last += 1;
        // The relay gets them in order, so only the last one to a setting matters.
        open.pending.retain(|change| change.key != key);
        open.pending.push(Change {
            number: self.data.last,
            key,
            value,
        });
        true
    }

    /// The changes that are waiting, after the one with this number.
    pub fn unsent(&self, after: u64) -> Vec<Change> {
        let open = self.data.open.iter();
        open.flat_map(|open| &open.pending)
            .filter(|change| change.number > after)
            .cloned()
            .collect()
    }

    /// Takes over what the relay has. Changes that wait for another organization, or were made by
    /// someone else, can't go here.
    pub fn welcome(
        &mut self,
        organization: Organization,
        person: Person,
        settings: Settings,
        applied: u64,
    ) {
        let before = self.data.open.take();
        let before = before
            .filter(|open| open.organization.id == organization.id && open.person.id == person.id);
        self.data.last = self.data.last.max(applied);
        self.data.open = Some(Open {
            organization,
            person,
            settings,
            pending: before.map(|open| open.pending).unwrap_or_default(),
        });
        self.dealt_with(applied);
    }

    pub fn changed(&mut self, key: Key, value: Option<Value>, number: Option<u64>) {
        if let Some(open) = &mut self.data.open {
            apply(&mut open.settings, key, value);
        }
        if let Some(number) = number {
            self.dealt_with(number);
        }
    }

    /// The relay has dealt with our changes up to this number.
    pub fn dealt_with(&mut self, number: u64) {
        if let Some(open) = &mut self.data.open {
            open.pending.retain(|change| change.number > number);
        }
    }
}

impl Data {
    fn new() -> Self {
        Self {
            device: random_id::<16>(),
            last: 0,
            open: None,
        }
    }
}

fn apply(settings: &mut Settings, key: Key, value: Option<Value>) {
    match value {
        Some(value) => settings.insert(key, value),
        None => settings.remove(&key),
    };
}

fn create_private(directory: &Path) -> io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(directory)
}

#[cfg(test)]
mod tests {
    use super::*;
    use relay_protocol::organization::is_device;
    use serde_json::json;
    use tempfile::{TempDir, tempdir};

    fn store() -> (TempDir, Store) {
        let directory = tempdir().expect("there is room");
        let store = Store::open(directory.path().join("a/b")).expect("it opens");
        (directory, store)
    }

    fn key(text: &str) -> Key {
        text.parse().expect("the key is right")
    }

    fn welcome(store: &mut Store, organization: &str, settings: &[(&str, i32)], applied: u64) {
        let of = |text: &str| text.to_owned();
        store.welcome(
            Organization {
                id: of(organization),
                name: of("Team"),
            },
            Person {
                id: of("user_1"),
                name: of("Ada"),
            },
            settings
                .iter()
                .map(|(name, value)| (key(name), json!(value)))
                .collect(),
            applied,
        );
    }

    fn shown(store: &Store) -> Value {
        json!(store.workspace(true).expect("one is open").settings)
    }

    #[test]
    fn the_device_is_a_proper_one_and_stays_the_same() {
        let (directory, store) = store();
        let device = store.device().to_owned();
        assert!(is_device(&device));
        store.save().expect("it is saved");
        drop(store);
        let store = Store::open(directory.path().join("a/b")).expect("it opens");
        assert_eq!(store.device(), device);
    }

    #[test]
    fn only_one_client_can_use_a_directory() {
        let (directory, store) = store();
        let path = directory.path().join("a/b");
        assert!(matches!(
            Store::open(path.clone()),
            Err(OpenError::AlreadyOpen)
        ));
        drop(store);
        assert!(Store::open(path).is_ok());
    }

    #[test]
    fn damaged_settings_do_not_keep_the_app_from_opening() {
        let (directory, store) = store();
        drop(store);
        let path = directory.path().join("a/b");
        fs::write(path.join("settings.json"), "{ \"device\": ").expect("it is written");
        let store = Store::open(path).expect("it opens");
        assert!(store.workspace(true).is_none());
    }

    #[test]
    fn own_changes_show_until_the_relay_has_put_them_in_order() {
        let (_directory, mut store) = store();
        assert!(!store.change(key("a"), Some(json!(1))));
        welcome(&mut store, "org_1", &[("a", 0), ("b", 0)], 0);
        assert!(store.change(key("a"), Some(json!(1))));
        assert!(store.change(key("b"), None));
        assert_eq!(shown(&store), json!({ "a": 1 }));

        // Someone else was faster, so ours comes after it.
        store.changed(key("a"), Some(json!(7)), None);
        assert_eq!(shown(&store), json!({ "a": 1 }));
        store.changed(key("a"), Some(json!(1)), Some(1));
        store.changed(key("b"), None, Some(2));
        assert_eq!(shown(&store), json!({ "a": 1 }));
        assert!(store.unsent(0).is_empty());

        // Now theirs comes after ours.
        store.changed(key("a"), Some(json!(8)), None);
        assert_eq!(shown(&store), json!({ "a": 8 }));
    }

    #[test]
    fn a_refused_change_disappears() {
        let (_directory, mut store) = store();
        welcome(&mut store, "org_1", &[("a", 0)], 0);
        store.change(key("a"), Some(json!(1)));
        store.dealt_with(1);
        assert_eq!(shown(&store), json!({ "a": 0 }));
    }

    #[test]
    fn only_the_last_change_to_a_setting_waits() {
        let (_directory, mut store) = store();
        welcome(&mut store, "org_1", &[], 0);
        for number in 1..=3 {
            store.change(key("a"), Some(json!(number)));
            store.change(key(&format!("b{number}")), Some(json!(number)));
        }
        let unsent = store.unsent(0);
        let numbers: Vec<_> = unsent.iter().map(|change| change.number).collect();
        assert_eq!(numbers, [2, 4, 5, 6]);
        assert_eq!(store.unsent(4).len(), 2);
        // The confirmation of an earlier one does not undo the last.
        store.changed(key("a"), Some(json!(1)), Some(1));
        assert_eq!(shown(&store)["a"], json!(3));
    }

    #[test]
    fn changes_wait_for_the_organization_they_were_made_in() {
        let (directory, mut store) = store();
        welcome(&mut store, "org_1", &[], 0);
        store.change(key("a"), Some(json!(1)));
        store.change(key("b"), Some(json!(2)));
        store.save().expect("it is saved");
        drop(store);

        let mut store = Store::open(directory.path().join("a/b")).expect("it opens");
        assert_eq!(shown(&store), json!({ "a": 1, "b": 2 }));
        // The relay got the first one before the connection broke.
        welcome(&mut store, "org_1", &[("a", 1)], 1);
        assert_eq!(store.unsent(0).len(), 1);
        welcome(&mut store, "org_2", &[], 0);
        assert!(store.unsent(0).is_empty());
        assert_eq!(shown(&store), json!({}));
    }

    #[test]
    fn new_changes_count_on_from_what_the_relay_knows() {
        let (_directory, mut store) = store();
        welcome(&mut store, "org_1", &[], 41);
        store.change(key("a"), Some(json!(1)));
        assert_eq!(store.unsent(0)[0].number, 42);
    }

    #[test]
    fn nothing_is_left_after_clearing() {
        let (directory, mut store) = store();
        welcome(&mut store, "org_1", &[("a", 1)], 0);
        let device = store.device().to_owned();
        store.save().expect("it is saved");
        store.clear().expect("it is removed");
        store.clear().expect("it is fine if there is nothing");
        assert!(store.workspace(true).is_none());
        assert_ne!(store.device(), device);
        assert!(!directory.path().join("a/b/settings.json").exists());
    }
}
