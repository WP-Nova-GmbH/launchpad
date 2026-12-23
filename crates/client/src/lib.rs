//! What every Launchpad app does behind its interface.
//!
//! A [`Client`] signs a person in with the browser and connects to the relay, which finds their
//! organization or makes one. After that it keeps the settings of the organization in sync: a
//! change shows at once, is written to disk, and goes out as soon as there is a connection.
//!
//! An app draws the latest [`View`] and calls the functions of [`Client`]. None of them wait.

mod account;
mod connection;
mod keeper;
mod settings;
mod store;

use std::{
    io,
    path::PathBuf,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};

use relay_protocol::organization::{Change, Key, MAX_VALUE, Refusal, Update};
use serde_json::Value;
use tokio::sync::{Notify, mpsc, watch};
use tracing::warn;
use url::Url;

pub use account::REDIRECT;
pub use keeper::{Keychain, Vault};
pub use relay_protocol::organization::{Organization, Person, Settings};
pub use settings::{Appearance, Color, Project, Workspace, short_address};

use crate::{
    account::{Account, Session},
    keeper::Keeper,
    store::Store,
};

/// Keeps one person signed in. Copies of it are the same client.
#[derive(Clone)]
pub struct Client {
    shared: Arc<Shared>,
    commands: mpsc::UnboundedSender<Command>,
}

/// Where a client connects to and what it needs from the computer it runs on.
pub struct Options {
    /// The relay's address, such as `https://relay.example.com`.
    pub relay: Url,
    /// Where the client keeps its copy of the settings. Only one client can use it at a time.
    pub directory: PathBuf,
    pub vault: Box<dyn Vault>,
    /// Opens a page in the browser.
    pub browser: Browser,
}

pub type Browser = Box<dyn Fn(&Url) -> io::Result<()> + Send + Sync>;

/// The person's own browser.
pub fn system_browser() -> Browser {
    Box::new(|url| webbrowser::open(url.as_str()))
}

/// What an app shows.
#[derive(Clone, Debug, PartialEq)]
pub struct View {
    pub stage: Stage,
    /// What went wrong last, until it is over or the person does something else.
    pub problem: Option<Problem>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Stage {
    SignedOut,
    /// The browser is open, and the person signs in there.
    SigningIn,
    /// Someone is signed in, but their organization has not arrived yet.
    Opening,
    Open(Workspace),
}

/// What went wrong, in words for the person.
#[derive(Clone, Debug, PartialEq, thiserror::Error)]
pub enum Problem {
    #[error("Launchpad can’t be reached. Check your internet connection.")]
    Unreachable,
    #[error("Signing in isn’t set up on this relay yet.")]
    NotSetUp,
    #[error("Your browser didn’t open.")]
    NoBrowser,
    #[error("Another app is using the port that signing in needs. Close it and try again.")]
    PortInUse,
    #[error("Signing in didn’t work. Try again.")]
    SignInFailed,
    #[error("You were signed out. Sign in again to keep your changes in sync.")]
    SignedOut,
    #[error("Your sign-in couldn’t be saved, so you’ll have to sign in again next time.")]
    NotKept,
    #[error("Your changes couldn’t be saved on this computer.")]
    NotStored,
    #[error("That was too large to save.")]
    TooLarge,
    #[error("Only the person themselves can change that.")]
    NotYours,
}

#[derive(Debug, thiserror::Error)]
pub enum OpenError {
    #[error("Launchpad is already open")]
    AlreadyOpen,
    #[error("the relay's address has to start with https://")]
    Insecure,
    #[error("can't use {0}: {1}")]
    Directory(PathBuf, io::Error),
}

enum Command {
    SignIn,
    Cancel,
    SignOut,
}

struct Shared {
    relay: Url,
    browser: Browser,
    http: reqwest::Client,
    state: Mutex<State>,
    view: watch::Sender<View>,
    /// There is a change to send.
    changed: Notify,
}

struct State {
    store: Store,
    stage: Phase,
    problem: Option<Problem>,
    connected: bool,
}

#[derive(Clone, Copy, PartialEq)]
enum Phase {
    SignedOut,
    SigningIn,
    SignedIn,
}

impl Client {
    /// Starts a client. Has to be called on a Tokio runtime, and runs until the last copy of the
    /// client is gone.
    pub fn open(options: Options) -> Result<Self, OpenError> {
        if !is_safe(&options.relay) {
            return Err(OpenError::Insecure);
        }
        let store = Store::open(options.directory)?;
        let state = State {
            store,
            // Until we know better. This way the settings are there right away.
            stage: Phase::SignedIn,
            problem: None,
            connected: false,
        };
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(20))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap_or_default();
        let shared = Arc::new(Shared {
            relay: options.relay,
            browser: options.browser,
            http,
            view: watch::Sender::new(state.view()),
            state: Mutex::new(state),
            changed: Notify::new(),
        });
        let (commands, inbox) = mpsc::unbounded_channel();
        tokio::spawn(run(
            Arc::clone(&shared),
            Keeper::start(options.vault),
            inbox,
        ));
        Ok(Self { shared, commands })
    }

    /// The latest view, and every one after it.
    pub fn view(&self) -> watch::Receiver<View> {
        self.shared.view.subscribe()
    }

    /// Opens the browser to sign in or to make an account.
    pub fn sign_in(&self) {
        self.send(Command::SignIn);
    }

    /// Stops waiting for the browser.
    pub fn cancel_sign_in(&self) {
        self.send(Command::Cancel);
    }

    /// Signs out and removes everything from this computer, also changes that are not synced yet.
    pub fn sign_out(&self) {
        self.send(Command::SignOut);
    }

    /// Changes a setting of the organization that is open. Nothing removes it.
    pub fn set(&self, key: Key, value: Option<Value>) {
        self.shared.update(|state| {
            state.problem = None;
            let size = value.as_ref().map_or(0, |value| value.to_string().len());
            if size > MAX_VALUE {
                state.problem = Some(Problem::TooLarge);
            } else if state.store.change(key, value) {
                state.save();
            }
        });
        self.shared.changed.notify_one();
    }

    fn send(&self, command: Command) {
        // Fails only if the runtime is shutting down.
        let _ = self.commands.send(command);
    }
}

impl Shared {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Changes the state and shows it, if there is anything new to see.
    fn update<T>(&self, change: impl FnOnce(&mut State) -> T) -> T {
        let mut state = self.state();
        let result = change(&mut state);
        let view = state.view();
        self.view.send_if_modified(|shown| {
            let is_new = *shown != view;
            *shown = view;
            is_new
        });
        result
    }

    fn enter(&self, stage: Phase, problem: Option<Problem>) {
        self.update(|state| {
            state.stage = stage;
            state.problem = problem;
            state.connected = false;
        });
    }
}

impl State {
    fn view(&self) -> View {
        let stage = match self.stage {
            Phase::SignedOut => Stage::SignedOut,
            Phase::SigningIn => Stage::SigningIn,
            Phase::SignedIn => match self.store.workspace(self.connected) {
                Some(workspace) => Stage::Open(workspace),
                None => Stage::Opening,
            },
        };
        View {
            stage,
            problem: self.problem.clone(),
        }
    }

    fn save(&mut self) {
        if let Err(error) = self.store.save() {
            warn!("can't save the settings: {error}");
            self.problem = Some(Problem::NotStored);
        }
    }

    /// Takes in what the relay says.
    fn receive(&mut self, update: Update) {
        match update {
            Update::Welcome {
                organization,
                person,
                settings,
                applied,
            } => {
                self.connected = true;
                self.problem = None;
                self.store.welcome(organization, person, settings, applied);
            }
            Update::Changed { key, value, number } => self.store.changed(key, value, number),
            Update::Refused { number, reason } => {
                self.problem = Some(match reason {
                    Refusal::TooLarge => Problem::TooLarge,
                    Refusal::NotYours => Problem::NotYours,
                });
                self.store.dealt_with(number);
            }
        }
        self.save();
    }

    fn unsent(&self, after: u64) -> Vec<Change> {
        self.store.unsent(after)
    }
}

/// Goes from signed out to signed in and back until the last [`Client`] is gone.
async fn run(shared: Arc<Shared>, keeper: Keeper, mut commands: mpsc::UnboundedReceiver<Command>) {
    let account = Account::new(&shared);
    let mut session = keeper.load().await;
    let mut problem = None;
    loop {
        let mut signed_in = match session.take() {
            Some(session) => session,
            None => {
                shared.enter(Phase::SignedOut, problem.take());
                loop {
                    match commands.recv().await {
                        Some(Command::SignIn) => break,
                        Some(Command::Cancel | Command::SignOut) => {}
                        None => return,
                    }
                }
                shared.enter(Phase::SigningIn, None);
                let result = tokio::select! {
                    result = account.sign_in() => result,
                    more = until(&mut commands, |command| !matches!(command, Command::SignIn)) => {
                        if !more { return }
                        Err(None)
                    }
                };
                match result {
                    Ok(session) => {
                        shared.enter(Phase::SignedIn, None);
                        keep(&shared, &keeper, &session).await;
                        session
                    }
                    Err(reason) => {
                        problem = reason;
                        continue;
                    }
                }
            }
        };
        shared.update(|state| state.stage = Phase::SignedIn);
        tokio::select! {
            () = connection::stay_connected(&shared, &account, &keeper, &mut signed_in) => {
                // Only the sign-in is over. The changes wait for the same person to come back.
                keeper.forget().await;
                problem = Some(Problem::SignedOut);
            }
            more = until(&mut commands, |command| matches!(command, Command::SignOut)) => {
                if !more { return }
                shared.enter(Phase::SignedOut, None);
                let cleared = shared.state().store.clear();
                if let Err(error) = cleared {
                    warn!("can't remove the settings: {error}");
                }
                keeper.forget().await;
                account.end(&signed_in).await;
            }
        }
    }
}

/// Waits for a command and ignores others. Returns false if there will be no more.
async fn until(
    commands: &mut mpsc::UnboundedReceiver<Command>,
    is_right: impl Fn(&Command) -> bool,
) -> bool {
    loop {
        match commands.recv().await {
            Some(command) if is_right(&command) => return true,
            Some(_) => {}
            None => return false,
        }
    }
}

async fn keep(shared: &Shared, keeper: &Keeper, session: &Session) {
    if !keeper.save(session).await {
        shared.update(|state| state.problem = Some(Problem::NotKept));
    }
}

/// Whether nobody on the way can read or change what goes to this address.
fn is_safe(url: &Url) -> bool {
    match url.scheme() {
        "https" => true,
        "http" => match url.host() {
            Some(url::Host::Ipv4(address)) => address.is_loopback(),
            Some(url::Host::Ipv6(address)) => address.is_loopback(),
            Some(url::Host::Domain(name)) => name == "localhost",
            None => false,
        },
        _ => false,
    }
}

/// Letters and digits that nobody else has.
fn random_id<const BYTES: usize>() -> String {
    let mut bytes = [0; BYTES];
    #[expect(
        clippy::expect_used,
        reason = "without randomness nothing here is safe, signing in least of all"
    )]
    getrandom::fill(&mut bytes).expect("the system has randomness");
    data_encoding::BASE32_NOPAD
        .encode(&bytes)
        .to_ascii_lowercase()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_encrypted_or_local_addresses_are_safe() {
        for (url, safe) in [
            ("https://relay.example.com", true),
            ("http://127.0.0.1:8787", true),
            ("http://localhost:8787", true),
            ("http://[::1]:8787", true),
            ("http://relay.example.com", false),
            ("http://localhost.example.com", false),
            ("http://10.0.0.1", false),
            ("ftp://localhost", false),
        ] {
            assert_eq!(is_safe(&url.parse().expect("a URL")), safe, "{url}");
        }
    }
}
