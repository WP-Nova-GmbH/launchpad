//! Signs in like a person does, on several devices, with a relay on this machine and a stand-in
//! for Clerk. Needs Node, for Cloudflare's `wrangler`.

#![allow(
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::panic,
    reason = "a test that panics has failed, and that is all"
)]

use std::{
    path::Path,
    sync::{Arc, LazyLock, Mutex, MutexGuard, PoisonError},
    time::Duration,
};

use client::{Appearance, Client, Color, Options, Problem, Project, Stage, Vault, View, Workspace};
use relay_testing::{Clerk, Relay};
use serde_json::{Value, json};
use tempfile::TempDir;
use tokio::{
    io::copy_bidirectional,
    net::{TcpListener, TcpStream},
    sync::watch,
    time::{sleep, timeout},
};
use url::Url;

const PATIENCE: Duration = Duration::from_secs(45);

struct World {
    relay: Relay,
    clerk: Clerk,
}

static WORLD: LazyLock<World> = LazyLock::new(|| {
    let clerk = Clerk::start();
    let vars = clerk.vars();
    let vars: Vec<_> = vars
        .iter()
        .map(|(name, value)| (*name, value.as_str()))
        .collect();
    let state = concat!(env!("CARGO_TARGET_TMPDIR"), "/client");
    World {
        relay: Relay::start(state, &vars),
        clerk,
    }
});

/// Only one sign-in at a time fits on the port that Clerk sends people back to.
static SIGN_IN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// A computer or phone. What it stores stays when the app closes.
struct Device {
    directory: TempDir,
    vault: Drawer,
    network: Network,
    browser: Arc<Mutex<Browser>>,
}

/// Someone's browser. It signs in as a person without asking.
#[derive(Default)]
struct Browser {
    person: Option<String>,
    /// Does nothing when a page is opened in it.
    is_idle: bool,
    /// The page that it was asked to open.
    asked: Option<Url>,
    /// What the last page says.
    page: String,
}

#[derive(Clone, Default)]
struct Drawer(Arc<Mutex<Option<Vec<u8>>>>);

impl Vault for Drawer {
    fn load(&self) -> Result<Option<Vec<u8>>, String> {
        Ok(lock(&self.0).clone())
    }

    fn save(&self, secret: &[u8]) -> Result<(), String> {
        *lock(&self.0) = Some(secret.to_vec());
        Ok(())
    }

    fn clear(&self) -> Result<(), String> {
        *lock(&self.0) = None;
        Ok(())
    }
}

impl Drawer {
    fn read(&self) -> Option<Value> {
        let secret = lock(&self.0).clone()?;
        Some(serde_json::from_slice(&secret).expect("it is JSON"))
    }

    fn change(&self, name: &str, value: Value) {
        let mut session = self.read().expect("someone is signed in");
        session[name] = value;
        *lock(&self.0) = Some(session.to_string().into_bytes());
    }
}

/// The way to the relay, which can be cut.
struct Network {
    address: Url,
    works: watch::Sender<bool>,
}

impl Network {
    async fn new() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("a port");
        let address = listener.local_addr().expect("an address");
        let (works, state) = watch::channel(true);
        let relay = tokio::task::spawn_blocking(|| WORLD.relay.host.clone())
            .await
            .expect("the relay runs");
        tokio::spawn(async move {
            while let Ok((mut near, _)) = listener.accept().await {
                let (mut state, relay) = (state.clone(), relay.clone());
                if !*state.borrow() {
                    continue;
                }
                tokio::spawn(async move {
                    let mut far = TcpStream::connect(relay).await.expect("the relay runs");
                    tokio::select! {
                        _ = copy_bidirectional(&mut near, &mut far) => {}
                        _ = state.wait_for(|works| !works) => {}
                    }
                });
            }
        });
        Self {
            address: format!("http://{address}").parse().expect("a URL"),
            works,
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Goes through Clerk's pages, back to the app, and returns what the last page says.
async fn browse(page: Url, person: Option<String>) -> String {
    let mut request = reqwest::Client::new().get(page);
    if let Some(person) = person {
        request = request.header("Person", person);
    }
    let response = request.send().await.expect("the page opens");
    response.text().await.expect("the page is whole")
}

impl Device {
    /// A new device in the hands of a person.
    async fn of(person: &str) -> Self {
        Self {
            directory: tempfile::tempdir().expect("there is room"),
            vault: Drawer::default(),
            network: Network::new().await,
            browser: Arc::new(Mutex::new(Browser {
                person: Some(person.to_owned()),
                ..Browser::default()
            })),
        }
    }

    fn browser(&self) -> MutexGuard<'_, Browser> {
        lock(&self.browser)
    }

    async fn until_page_says(&self, text: &str) {
        while !self.browser().page.contains(text) {
            sleep(Duration::from_millis(20)).await;
        }
    }

    fn open(&self) -> App {
        self.open_with(self.network.address.clone())
    }

    fn open_with(&self, relay: Url) -> App {
        let browser = Arc::clone(&self.browser);
        let client = Client::open(Options {
            relay,
            directory: self.directory.path().to_owned(),
            vault: Box::new(self.vault.clone()),
            browser: Box::new(move |url| {
                let mut state = lock(&browser);
                state.asked = Some(url.clone());
                if !state.is_idle {
                    let (page, person) = (url.clone(), state.person.clone());
                    let browser = Arc::clone(&browser);
                    tokio::spawn(async move {
                        let text = browse(page, person).await;
                        lock(&browser).page = text;
                    });
                }
                Ok(())
            }),
        });
        let client = client.expect("the client starts");
        App {
            view: client.view(),
            client,
        }
    }

    /// Opens the app and signs in.
    async fn sign_in(&self) -> App {
        let mut app = self.open();
        app.sign_in().await;
        app
    }
}

struct App {
    client: Client,
    view: watch::Receiver<View>,
}

impl App {
    async fn until(&mut self, what: &str, is_right: impl Fn(&View) -> bool) -> View {
        let waiting = self.view.wait_for(|view| is_right(view));
        let found = timeout(PATIENCE, waiting)
            .await
            .map(|view| view.expect("the client runs").clone());
        found.unwrap_or_else(|_| panic!("not {what}: {:?}", self.view.borrow()))
    }

    async fn until_open(&mut self, what: &str, is_right: impl Fn(&Workspace) -> bool) -> Workspace {
        let view = self
            .until(what, |view| match &view.stage {
                Stage::Open(workspace) => is_right(workspace),
                _ => false,
            })
            .await;
        match view.stage {
            Stage::Open(workspace) => workspace,
            _ => unreachable!("we just checked"),
        }
    }

    async fn until_synced(&mut self) -> Workspace {
        self.until_open("synced", |open| open.connected && open.unsynced == 0)
            .await
    }

    async fn until_signed_out(&mut self) -> Option<Problem> {
        let is_out = |view: &View| view.stage == Stage::SignedOut;
        self.until("signed out", is_out).await.problem
    }

    async fn sign_in(&mut self) -> Workspace {
        self.until_signed_out().await;
        let _only_one = SIGN_IN.lock().await;
        self.client.sign_in();
        self.until_synced().await
    }

    fn add_project(&self, name: &str) -> Project {
        let project = Project::new(name.to_owned(), Color::Violet, "");
        self.client.save_project(&project);
        project
    }

    /// Closes the app and waits until it is gone.
    async fn close(self) {
        let Self { client, view } = self;
        drop((client, view));
        // The lock on the directory is gone once the client has stopped.
        sleep(Duration::from_millis(300)).await;
    }
}

fn names(workspace: &Workspace) -> Vec<String> {
    let projects = workspace.projects().into_iter();
    projects.map(|project| project.name).collect()
}

fn person() -> String {
    WORLD.clerk.add_person(Some("Ada"), Some("Lovelace"))
}

#[tokio::test(flavor = "multi_thread")]
async fn what_is_set_on_one_device_shows_on_the_other() {
    let ada = person();
    let (laptop, phone) = (Device::of(&ada).await, Device::of(&ada).await);
    let mut on_laptop = laptop.sign_in().await;
    let mut on_phone = phone.sign_in().await;
    let first = on_laptop.until_synced().await;
    assert_eq!(first.name(), "Ada's organization");
    assert_eq!(first.person.name, "Ada Lovelace");
    assert_eq!(
        first.organization,
        on_phone.until_synced().await.organization
    );
    assert_eq!(WORLD.clerk.organizations_of(&ada).len(), 1);
    laptop.until_page_says("You’re signed in").await;

    let mut portal = on_laptop.add_project("Portal");
    let has_portal = |open: &Workspace| names(open) == ["Portal"];
    // It shows here before the relay knows.
    assert!(matches!(&on_laptop.view.borrow().stage, Stage::Open(open) if has_portal(open)));
    let seen = on_phone.until_open("there", has_portal).await;
    assert_eq!(seen.projects(), [portal.clone()]);

    portal.name = "Customer portal".to_owned();
    portal.color = Color::Teal;
    portal.repository = "github.com/acme/portal".to_owned();
    on_phone.client.save_project(&portal);
    let changed = |open: &Workspace| open.projects() == [portal.clone()];
    on_laptop.until_open("changed", changed).await;

    on_laptop.client.rename_organization("  Nova ");
    on_laptop
        .client
        .choose_appearance(&first.person, Appearance::Dark);
    on_laptop.client.remove_project(&portal.id);
    let is_done = |open: &Workspace| {
        open.name() == "Nova" && open.appearance() == Appearance::Dark && open.projects().is_empty()
    };
    on_phone.until_open("done", is_done).await;
    on_laptop.until_synced().await;

    on_phone.client.rename_organization("");
    on_phone
        .client
        .choose_appearance(&first.person, Appearance::Light);
    let is_back = |open: &Workspace| open.settings.is_empty() && open.unsynced == 0;
    on_laptop.until_open("back", is_back).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn changes_made_without_a_connection_go_out_later() {
    let ada = person();
    let (laptop, phone) = (Device::of(&ada).await, Device::of(&ada).await);
    let mut on_laptop = laptop.sign_in().await;
    let mut on_phone = phone.sign_in().await;
    on_laptop.add_project("One");
    on_laptop.until_synced().await;

    laptop.network.works.send_replace(false);
    on_laptop
        .until_open("offline", |open| !open.connected)
        .await;
    let two = on_laptop.add_project("Two");
    on_laptop.client.rename_organization("Draft");
    on_laptop.client.rename_organization("Nova");
    on_phone.add_project("Three");
    on_phone.until_synced().await;
    let waiting = on_laptop
        .until_open("waiting", |open| open.unsynced == 2)
        .await;
    assert_eq!(names(&waiting), ["One", "Two"]);

    // Closing the app in between loses nothing.
    on_laptop.close().await;
    let mut on_laptop = laptop.open();
    let shown = on_laptop.view.borrow().stage.clone();
    assert!(
        matches!(shown, Stage::Open(open) if names(&open) == ["One", "Two"] && !open.connected)
    );
    on_laptop.client.remove_project(&two.id);
    on_laptop.add_project("Four");

    laptop.network.works.send_replace(true);
    for app in [&mut on_laptop, &mut on_phone] {
        let all = |open: &Workspace| {
            names(open) == ["Four", "One", "Three"] && open.name() == "Nova" && open.unsynced == 0
        };
        app.until_open("the same everywhere", all).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn the_app_stays_signed_in() {
    let ada = person();
    let laptop = Device::of(&ada).await;
    let app = laptop.sign_in().await;
    app.close().await;
    laptop.browser().asked = None;

    // As if a day had passed, and the access token with it.
    let before = laptop.vault.read().expect("it is kept");
    laptop.vault.change("until", json!(0));
    let mut app = laptop.open();
    app.until_synced().await;
    let after = laptop.vault.read().expect("it is kept");
    assert_ne!(before["refresh_token"], after["refresh_token"]);
    assert_ne!(before["access_token"], after["access_token"]);
    app.close().await;

    // A token that the relay does not take, although it looks fresh.
    laptop.vault.change("access_token", json!("a.b.c"));
    let mut app = laptop.open();
    app.until_synced().await;
    assert_eq!(laptop.browser().asked, None);
    assert_eq!(WORLD.clerk.sign_ins_of(&ada), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn trouble_at_clerk_does_not_sign_anyone_out() {
    // A Clerk and a relay of its own, because this Clerk has trouble.
    let clerk = Clerk::start();
    let ada = clerk.add_person(Some("Ada"), None);
    let vars = clerk.vars();
    let vars: Vec<_> = vars
        .iter()
        .map(|(name, value)| (*name, value.as_str()))
        .collect();
    LazyLock::force(&WORLD);
    let state = concat!(env!("CARGO_TARGET_TMPDIR"), "/client-trouble");
    let relay = Relay::start(state, &vars);
    let address: Url = format!("http://{}", relay.host).parse().expect("a URL");

    let laptop = Device::of(&ada).await;
    let mut app = laptop.open_with(address.clone());
    app.sign_in().await;
    app.close().await;
    laptop.vault.change("until", json!(0));
    clerk.be_down(true);
    let mut app = laptop.open_with(address);
    app.add_project("One");
    sleep(Duration::from_secs(3)).await;
    app.until_open("waiting", |open| open.unsynced == 1).await;
    clerk.be_down(false);
    app.until_synced().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn someone_signed_out_elsewhere_keeps_their_changes() {
    let (ada, bob) = (person(), person());
    let laptop = Device::of(&ada).await;
    let mut app = laptop.sign_in().await;
    laptop.network.works.send_replace(false);
    app.until_open("offline", |open| !open.connected).await;
    app.add_project("One");
    app.close().await;

    WORLD.clerk.sign_out_everywhere(&ada);
    laptop.vault.change("until", json!(0));
    laptop.network.works.send_replace(true);
    let mut app = laptop.open();
    assert_eq!(app.until_signed_out().await, Some(Problem::SignedOut));
    assert!(laptop.vault.read().is_none());
    let back = app.sign_in().await;
    assert_eq!(names(&back), ["One"]);
    app.close().await;

    // But they are not for the next person.
    WORLD.clerk.sign_out_everywhere(&ada);
    laptop.vault.change("until", json!(0));
    let mut app = laptop.open();
    app.until_signed_out().await;
    laptop.browser().person = Some(bob.clone());
    let of_bob = app.sign_in().await;
    assert_eq!(of_bob.person.id, bob);
    assert!(of_bob.settings.is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn signing_out_leaves_nothing_behind() {
    let ada = person();
    let laptop = Device::of(&ada).await;
    let mut app = laptop.sign_in().await;
    app.add_project("One");
    app.until_synced().await;
    assert!(is_there(laptop.directory.path()));
    app.client.sign_out();
    assert_eq!(app.until_signed_out().await, None);
    timeout(PATIENCE, async {
        while WORLD.clerk.sign_ins_of(&ada) > 0 {
            sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("the sign-in is over at Clerk, too");
    assert!(laptop.vault.read().is_none());
    assert!(!is_there(laptop.directory.path()));

    // And signing in again brings it back.
    assert_eq!(names(&app.sign_in().await), ["One"]);
}

fn is_there(directory: &Path) -> bool {
    directory.join("settings.json").exists()
}

#[tokio::test(flavor = "multi_thread")]
async fn signing_in_can_be_cancelled() {
    let ada = person();
    let laptop = Device::of(&ada).await;
    let mut app = laptop.open();
    app.until_signed_out().await;
    let only_one = SIGN_IN.lock().await;

    // In the browser.
    laptop.browser().person = None;
    app.client.sign_in();
    let is_signing_in = |view: &View| view.stage == Stage::SigningIn;
    app.until("signing in", is_signing_in).await;
    assert_eq!(app.until_signed_out().await, None);
    laptop.until_page_says("You’re not signed in").await;

    // In the app.
    laptop.browser().is_idle = true;
    laptop.browser().asked = None;
    app.client.sign_in();
    app.until("signing in", is_signing_in).await;
    while laptop.browser().asked.is_none() {
        sleep(Duration::from_millis(20)).await;
    }
    app.client.cancel_sign_in();
    assert_eq!(app.until_signed_out().await, None);

    // Then it works like the first time.
    laptop.browser().is_idle = false;
    laptop.browser().person = Some(ada);
    drop(only_one);
    app.sign_in().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn pages_from_elsewhere_do_not_disturb_signing_in() {
    let (ada, eve) = (person(), person());
    let laptop = Device::of(&ada).await;
    let mut app = laptop.open();
    app.until_signed_out().await;
    let _only_one = SIGN_IN.lock().await;
    laptop.browser().is_idle = true;
    app.client.sign_in();
    let page = loop {
        if let Some(page) = laptop.browser().asked.clone() {
            break page;
        }
        sleep(Duration::from_millis(20)).await;
    };

    // Eve's sign-in, which she tries to put under Ada's.
    let foreign = page.as_str().replace("&state=", "&state=x");
    let answer = browse(foreign.parse().expect("a URL"), Some(eve)).await;
    assert!(answer.contains("out of date"), "{answer}");
    let state = page
        .query_pairs()
        .find_map(|(name, value)| (name == "state").then(|| value.into_owned()))
        .expect("there is a state");
    for strange in [
        "".to_owned(),
        "code=1".to_owned(),
        format!("code=1&state={state}&iss=https://example.com"),
    ] {
        let url = format!("{}?{strange}", client::REDIRECT);
        let answer = browse(url.parse().expect("a URL"), None).await;
        assert!(answer.contains("out of date"), "{answer}");
    }
    assert_eq!(app.view.borrow().stage, Stage::SigningIn);

    let answer = browse(page, Some(ada.clone())).await;
    assert!(answer.contains("You’re signed in"), "{answer}");
    assert_eq!(app.until_synced().await.person.id, ada);
}

#[tokio::test(flavor = "multi_thread")]
async fn problems_with_signing_in_are_explained() {
    let ada = person();
    let laptop = Device::of(&ada).await;
    let mut app = laptop.open();
    app.until_signed_out().await;
    let _only_one = SIGN_IN.lock().await;
    let failed = |view: &View| view.stage == Stage::SignedOut && view.problem.is_some();

    laptop.network.works.send_replace(false);
    app.client.sign_in();
    let view = app.until("failed", failed).await;
    assert_eq!(view.problem, Some(Problem::Unreachable));
    laptop.network.works.send_replace(true);

    let port = client::REDIRECT.trim_start_matches("http://");
    let port = port.trim_end_matches("/callback");
    let other = TcpListener::bind(port).await.expect("the port is free");
    app.client.sign_in();
    app.until("trying again", |view| view.problem.is_none())
        .await;
    let view = app.until("failed", failed).await;
    assert_eq!(view.problem, Some(Problem::PortInUse));
    drop(other);
    app.close().await;

    // There is no way to sign in at this address.
    let mut app = laptop.open_with(WORLD.clerk.issuer.parse().expect("a URL"));
    app.until_signed_out().await;
    app.client.sign_in();
    let view = app.until("failed", failed).await;
    assert_eq!(view.problem, Some(Problem::NotSetUp));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_change_that_is_not_allowed_is_taken_back() {
    let ada = person();
    let laptop = Device::of(&ada).await;
    let mut app = laptop.sign_in().await;
    let key = "people/user_other/appearance".parse().expect("a key");
    app.client.set(key, Some(json!("dark")));
    let view = app
        .until("refused", |view| view.problem == Some(Problem::NotYours))
        .await;
    assert!(matches!(view.stage, Stage::Open(open) if open.settings.is_empty()));

    let key = "notes".parse().expect("a key");
    app.client.set(key, Some(json!("x".repeat(70_000))));
    let view = app
        .until("refused", |view| view.problem == Some(Problem::TooLarge))
        .await;
    assert!(matches!(view.stage, Stage::Open(open) if open.settings.is_empty()));

    app.add_project("One");
    app.until("over", |view| view.problem.is_none()).await;
    assert_eq!(names(&app.until_synced().await), ["One"]);
}
