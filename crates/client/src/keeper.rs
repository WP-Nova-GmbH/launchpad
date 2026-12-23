use std::{sync::mpsc, thread};

use tokio::sync::oneshot;
use tracing::warn;

use crate::account::Session;

/// A safe place for the sign-in. Its functions can take a while, because the system may ask the
/// person first.
pub trait Vault: Send {
    fn load(&self) -> Result<Option<Vec<u8>>, String>;
    fn save(&self, secret: &[u8]) -> Result<(), String>;
    fn clear(&self) -> Result<(), String>;
}

/// The system's own place for passwords, such as Keychain on a Mac.
pub struct Keychain {
    /// Sign-ins with different names are kept apart.
    pub name: String,
}

impl Keychain {
    fn entry(&self) -> keyring::Result<keyring::Entry> {
        keyring::Entry::new("Launchpad", &self.name)
    }
}

impl Vault for Keychain {
    fn load(&self) -> Result<Option<Vec<u8>>, String> {
        match self.entry().and_then(|entry| entry.get_secret()) {
            Ok(secret) => Ok(Some(secret)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }

    fn save(&self, secret: &[u8]) -> Result<(), String> {
        let entry = self.entry().map_err(|error| error.to_string())?;
        entry.set_secret(secret).map_err(|error| error.to_string())
    }

    fn clear(&self) -> Result<(), String> {
        match self.entry().and_then(|entry| entry.delete_credential()) {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(error.to_string()),
        }
    }
}

/// Uses the vault on a thread of its own, one thing after the other. So a sign-in that is still
/// being saved when the person signs out does not come back.
pub struct Keeper {
    jobs: mpsc::Sender<Job>,
}

type Job = Box<dyn FnOnce(&dyn Vault) + Send>;

impl Keeper {
    pub fn start(vault: Box<dyn Vault>) -> Self {
        let (jobs, inbox) = mpsc::channel::<Job>();
        thread::spawn(move || {
            for job in inbox {
                job(&*vault);
            }
        });
        Self { jobs }
    }

    pub async fn load(&self) -> Option<Session> {
        let secret = self.ask(|vault| vault.load()).await??;
        serde_json::from_slice(&secret).ok()
    }

    /// Returns false if it did not work.
    pub async fn save(&self, session: &Session) -> bool {
        let Ok(secret) = serde_json::to_vec(session) else {
            return false;
        };
        self.ask(move |vault| vault.save(&secret)).await.is_some()
    }

    pub async fn forget(&self) {
        self.ask(|vault| vault.clear()).await;
    }

    async fn ask<T: Send + 'static>(
        &self,
        question: impl FnOnce(&dyn Vault) -> Result<T, String> + Send + 'static,
    ) -> Option<T> {
        let (reply, answer) = oneshot::channel();
        let job = Box::new(move |vault: &dyn Vault| {
            let _ = reply.send(question(vault));
        });
        self.jobs.send(job).ok()?;
        answer
            .await
            .ok()?
            .inspect_err(|error| warn!("can't use the place for passwords: {error}"))
            .ok()
    }
}
