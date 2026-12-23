//! Signs in at a stand-in for Clerk and changes settings on several devices at once.
//! Needs Node, for Cloudflare's `wrangler`.

#![allow(
    clippy::expect_used,
    clippy::panic,
    reason = "a test that panics has failed, and that is all"
)]

use std::{
    sync::{
        LazyLock,
        atomic::{AtomicU32, Ordering},
    },
    time::Duration,
};

use futures_util::{SinkExt, StreamExt};
use relay_protocol::{
    CloseReason, PING, PONG,
    organization::{
        Change, DEVICE_HEADER, MAX_SETTINGS, MAX_VALUE, ORGANIZATION_PATH, Organization, Person,
        Refusal, SIGN_IN_PATH, Settings, SignIn, Update,
    },
};
use relay_testing::{Clerk, Relay};
use serde_json::{Value, json};
use tokio::{
    net::TcpStream,
    time::{sleep, timeout},
};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{self, Message, client::IntoClientRequest},
};

const PATIENCE: Duration = Duration::from_secs(15);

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
    let state = concat!(env!("CARGO_TARGET_TMPDIR"), "/organization");
    World {
        relay: Relay::start(state, &vars),
        clerk,
    }
});

/// Someone new, with their device.
fn person() -> String {
    WORLD.clerk.add_person(Some("Ada"), Some("Lovelace"))
}

struct Device {
    socket: WebSocketStream<MaybeTlsStream<TcpStream>>,
    organization: Organization,
    person: Person,
    settings: Settings,
    applied: u64,
}

/// Connects and returns the socket, or the status that the relay refused with.
async fn knock(
    token: &str,
    device: &str,
) -> Result<WebSocketStream<MaybeTlsStream<TcpStream>>, u16> {
    static CALLER: AtomicU32 = AtomicU32::new(0);
    let [_, a, b, c] = CALLER.fetch_add(1, Ordering::Relaxed).to_be_bytes();
    let mut request = format!("ws://{}{ORGANIZATION_PATH}", WORLD.relay.host)
        .into_client_request()
        .expect("the URL is right");
    let mut set = |name: &'static str, value: String| {
        let value = value.parse().expect("it fits in a header");
        request.headers_mut().insert(name, value);
    };
    set("CF-Connecting-IP", format!("10.{a}.{b}.{c}"));
    set("Authorization", format!("Bearer {token}"));
    set(DEVICE_HEADER, device.to_owned());
    match connect_async(request).await {
        Ok((socket, _)) => Ok(socket),
        Err(tungstenite::Error::Http(response)) => Err(response.status().as_u16()),
        Err(error) => panic!("{error}"),
    }
}

impl Device {
    async fn connect(person: &str, device: &str) -> Self {
        Self::connect_with(&WORLD.clerk.token(person), device).await
    }

    async fn connect_with(token: &str, device: &str) -> Self {
        let socket = knock(token, device).await.expect("the relay connects");
        let mut device = Self {
            socket,
            organization: Organization {
                id: String::new(),
                name: String::new(),
            },
            person: Person {
                id: String::new(),
                name: String::new(),
            },
            settings: Settings::new(),
            applied: 0,
        };
        match device.next().await {
            Update::Welcome {
                organization,
                person,
                settings,
                applied,
            } => {
                device.organization = organization;
                device.person = person;
                device.settings = settings;
                device.applied = applied;
            }
            other => panic!("expected a welcome, got {other:?}"),
        }
        device
    }

    async fn message(&mut self) -> Message {
        timeout(PATIENCE, self.socket.next())
            .await
            .expect("something arrives in time")
            .expect("the connection is open")
            .expect("the message is whole")
    }

    async fn next(&mut self) -> Update {
        match self.message().await {
            Message::Text(text) => serde_json::from_str(&text).expect("the update makes sense"),
            other => panic!("expected an update, got {other:?}"),
        }
    }

    async fn send(&mut self, message: Message) {
        self.socket.send(message).await.expect("it is sent");
    }

    async fn change(&mut self, number: u64, key: &str, value: Option<Value>) {
        let change = Change {
            number,
            key: key.parse().expect("the key is right"),
            value,
        };
        let text = serde_json::to_string(&change).expect("it can be written");
        self.send(Message::text(text)).await;
    }

    async fn set(&mut self, number: u64, key: &str, value: Value) {
        self.change(number, key, Some(value)).await;
    }

    async fn expect_changed(&mut self, key: &str, value: Option<Value>, number: Option<u64>) {
        let key = key.parse().expect("the key is right");
        assert_eq!(self.next().await, Update::Changed { key, value, number });
    }

    async fn expect_refused(&mut self, number: u64, reason: Refusal) {
        assert_eq!(self.next().await, Update::Refused { number, reason });
    }

    /// Checks that nothing else had arrived.
    async fn expect_quiet(&mut self) {
        self.send(Message::text(PING)).await;
        assert_eq!(self.message().await, Message::text(PONG));
    }

    async fn expect_close(&mut self, reason: CloseReason) {
        match self.message().await {
            Message::Close(Some(frame)) => {
                assert_eq!(CloseReason::from_code(frame.code.into()), Some(reason));
            }
            other => panic!("expected {reason:?}, got {other:?}"),
        }
    }
}

fn settings<const N: usize>(of: [(&str, Value); N]) -> Settings {
    of.into_iter()
        .map(|(key, value)| (key.parse().expect("the key is right"), value))
        .collect()
}

#[tokio::test]
async fn an_app_learns_where_to_sign_in() {
    let (status, body) = WORLD.relay.get(SIGN_IN_PATH).expect("the relay answers");
    assert_eq!(status, 200);
    let start = body.find('{').expect("there is JSON");
    let end = body.rfind('}').expect("there is JSON");
    let json = body.get(start..=end).expect("there is JSON");
    let sign_in: SignIn = serde_json::from_str(json).expect("it makes sense");
    assert_eq!(sign_in.issuer, WORLD.clerk.issuer);
    assert!(!sign_in.client_id.is_empty());
    assert!(!body.contains("sk_"));
}

#[tokio::test]
async fn signing_in_for_the_first_time_makes_an_organization() {
    let ada = person();
    let first = Device::connect(&ada, "device01").await;
    assert_eq!(first.organization.name, "Ada's organization");
    assert_eq!(first.person.id, ada);
    assert_eq!(first.person.name, "Ada Lovelace");
    assert_eq!((first.settings, first.applied), (Settings::new(), 0));

    let again = Device::connect(&ada, "device02").await;
    assert_eq!(again.organization, first.organization);
    assert_eq!(again.person, first.person);
    assert_eq!(WORLD.clerk.organizations_of(&ada), ["Ada's organization"]);
}

#[tokio::test]
async fn signing_in_on_many_devices_at_once_makes_one_organization() {
    let ada = person();
    let devices = (0..8).map(|number| {
        let ada = ada.clone();
        tokio::spawn(async move { Device::connect(&ada, &format!("device0{number}")).await })
    });
    let mut ids = Vec::new();
    for device in devices.collect::<Vec<_>>() {
        ids.push(device.await.expect("it connects").organization.id);
    }
    ids.dedup();
    assert_eq!(ids.len(), 1);
    assert_eq!(WORLD.clerk.organizations_of(&ada).len(), 1);
}

#[tokio::test]
async fn someone_without_a_name_gets_an_organization_too() {
    let nobody = WORLD.clerk.add_person(None, None);
    let device = Device::connect(&nobody, "device01").await;
    assert_eq!(device.organization.name, "My organization");
    assert_eq!(device.person.name, "");
}

#[tokio::test]
async fn people_work_in_the_organization_they_joined_last() {
    let (ada, team) = (person(), WORLD.clerk.add_organization("Team"));
    let own = Device::connect(&ada, "device01").await.organization;
    WORLD.clerk.join(&ada, &team);
    let device = Device::connect(&ada, "device01").await;
    assert_eq!(device.organization.id, team);
    WORLD.clerk.leave(&ada, &team);
    let device = Device::connect(&ada, "device01").await;
    assert_eq!(device.organization, own);
}

#[tokio::test]
async fn only_a_good_access_token_opens_an_organization() {
    let ada = person();
    let clerk = &WORLD.clerk;
    let stranger = Clerk::start();
    let good = clerk.token(&ada);
    let (head, rest) = good.split_once('.').expect("it has parts");
    let (_, signature) = rest.split_once('.').expect("it has parts");
    let bob = clerk.token("user_bob");
    let of_bob = bob.split('.').nth(1).expect("it has parts");
    for (what, token) in [
        ("nothing", String::new()),
        ("nonsense", "a.b.c".to_owned()),
        (
            "too old",
            clerk.token_with(&ada, |_, claims| claims.exp = claims.iat - 120),
        ),
        (
            "from elsewhere",
            clerk.token_with(&ada, |_, claims| {
                claims.iss = "https://example.com".to_owned()
            }),
        ),
        (
            "for another app",
            clerk.token_with(&ada, |_, claims| claims.client_id = "other".to_owned()),
        ),
        (
            "of another kind",
            clerk.token_with(&ada, |header, _| header.typ = Some("JWT".to_owned())),
        ),
        (
            "with an unknown key",
            clerk.token_with(&ada, |header, _| header.kid = Some("other".to_owned())),
        ),
        ("for no proper person", clerk.token("../organizations")),
        (
            "signed by someone else",
            stranger.token_with(&ada, |_, claims| claims.iss = clerk.issuer.clone()),
        ),
        (
            "with other contents",
            format!("{head}.{of_bob}.{signature}"),
        ),
    ] {
        assert_eq!(knock(&token, "device01").await.err(), Some(401), "{what}");
    }
    assert_eq!(clerk.organizations_of(&ada).len(), 0);
    assert_eq!(knock(&good, "a/b").await.err(), Some(400));
    assert!(knock(&good, "device01").await.is_ok());
}

#[tokio::test]
async fn a_banned_person_gets_no_further() {
    let ada = person();
    drop(Device::connect(&ada, "device01").await);
    WORLD.clerk.ban(&ada);
    let token = WORLD.clerk.token(&ada);
    assert_eq!(knock(&token, "device01").await.err(), Some(502));
}

#[tokio::test]
async fn everyone_in_the_organization_gets_every_change() {
    let (ada, bob) = (person(), person());
    let team = WORLD.clerk.add_organization("Team");
    WORLD.clerk.join(&ada, &team);
    WORLD.clerk.join(&bob, &team);
    let mut laptop = Device::connect(&ada, "laptop01").await;
    let mut phone = Device::connect(&ada, "phone001").await;
    let mut of_bob = Device::connect(&bob, "laptop01").await;

    let portal = json!({ "name": "Portal ⚓", "sizes": [1, 2.5, null, { "a": true }] });
    laptop.set(1, "projects/portal", portal.clone()).await;
    laptop
        .expect_changed("projects/portal", Some(portal.clone()), Some(1))
        .await;
    for other in [&mut phone, &mut of_bob] {
        other
            .expect_changed("projects/portal", Some(portal.clone()), None)
            .await;
    }

    of_bob.set(1, "organization/name", json!("Nova")).await;
    of_bob
        .expect_changed("organization/name", Some(json!("Nova")), Some(1))
        .await;
    phone.change(1, "projects/portal", None).await;
    for device in [&mut laptop, &mut of_bob] {
        if device.person.id == ada {
            device
                .expect_changed("organization/name", Some(json!("Nova")), None)
                .await;
        }
        device.expect_changed("projects/portal", None, None).await;
        device.expect_quiet().await;
    }

    let later = Device::connect(&bob, "phone001").await;
    assert_eq!(
        later.settings,
        settings([("organization/name", json!("Nova"))])
    );
}

#[tokio::test]
async fn organizations_do_not_see_each_other() {
    let (ada, bob) = (person(), person());
    let mut of_ada = Device::connect(&ada, "device01").await;
    let mut of_bob = Device::connect(&bob, "device01").await;
    of_ada.set(1, "secret/plan", json!("moon")).await;
    of_ada
        .expect_changed("secret/plan", Some(json!("moon")), Some(1))
        .await;
    of_bob.expect_quiet().await;
    let again = Device::connect(&bob, "device02").await;
    assert_eq!(again.settings, Settings::new());
}

#[tokio::test]
async fn a_change_that_is_sent_again_counts_once() {
    let ada = person();
    let mut laptop = Device::connect(&ada, "laptop01").await;
    laptop.set(4, "a", json!(1)).await;
    laptop.expect_changed("a", Some(json!(1)), Some(4)).await;
    let mut phone = Device::connect(&ada, "phone001").await;
    assert_eq!(phone.applied, 0);
    phone.set(1, "a", json!(2)).await;
    phone.expect_changed("a", Some(json!(2)), Some(1)).await;

    let mut laptop = Device::connect(&ada, "laptop01").await;
    assert_eq!(laptop.applied, 4);
    laptop.set(4, "a", json!(1)).await;
    laptop.set(3, "a", json!(0)).await;
    laptop.expect_quiet().await;
    phone.expect_quiet().await;
    laptop.set(5, "b", json!(3)).await;
    laptop.expect_changed("b", Some(json!(3)), Some(5)).await;
    assert_eq!(
        Device::connect(&ada, "device03").await.settings,
        settings([("a", json!(2)), ("b", json!(3))])
    );
}

#[tokio::test]
async fn personal_settings_are_only_changed_by_their_owner() {
    let (ada, bob) = (person(), person());
    let team = WORLD.clerk.add_organization("Team");
    WORLD.clerk.join(&ada, &team);
    WORLD.clerk.join(&bob, &team);
    let mut of_bob = Device::connect(&bob, "device01").await;
    let (hers, his) = (
        format!("people/{ada}/appearance"),
        format!("people/{bob}/appearance"),
    );
    of_bob.set(1, &hers, json!("dark")).await;
    of_bob.expect_refused(1, Refusal::NotYours).await;
    of_bob.change(2, &hers, None).await;
    of_bob.expect_refused(2, Refusal::NotYours).await;
    of_bob.set(3, &his, json!("dark")).await;
    of_bob
        .expect_changed(&his, Some(json!("dark")), Some(3))
        .await;
    assert_eq!(Device::connect(&bob, "device01").await.applied, 3);
}

#[tokio::test]
async fn there_is_a_limit_to_how_much_can_be_stored() {
    let ada = person();
    let mut device = Device::connect(&ada, "device01").await;
    // With the quotes around it.
    let largest = json!("x".repeat(MAX_VALUE - 2));
    device.set(1, "big", json!("x".repeat(MAX_VALUE - 1))).await;
    device.expect_refused(1, Refusal::TooLarge).await;
    let mut number = 1;
    let mut stored = 0;
    loop {
        number += 1;
        device
            .set(number, &format!("big/{number}"), largest.clone())
            .await;
        match device.next().await {
            Update::Changed { .. } => stored += 1,
            Update::Refused { reason, .. } => {
                assert_eq!(reason, Refusal::TooLarge);
                break;
            }
            other => panic!("unexpected {other:?}"),
        }
    }
    assert_eq!(stored, MAX_SETTINGS / MAX_VALUE - 1);

    // Another value in the same place, or something small, still fits.
    device.set(number + 1, "big/2", largest).await;
    assert!(matches!(device.next().await, Update::Changed { .. }));
    device.set(number + 2, "small", json!(1)).await;
    assert!(matches!(device.next().await, Update::Changed { .. }));
    let again = Device::connect(&ada, "device02").await;
    assert_eq!(again.settings.len(), stored + 1);
}

#[tokio::test]
async fn nonsense_ends_the_connection() {
    let ada = person();
    let nonsense = [
        Message::text("hello"),
        Message::text(r#"{"number":1,"key":"a b","value":1}"#),
        Message::text(r#"{"number":-1,"key":"a","value":1}"#),
        Message::text(r#"{"number":9007199254740993,"key":"a","value":1}"#),
        Message::binary(&b"{}"[..]),
    ];
    for message in nonsense {
        let mut device = Device::connect(&ada, "device01").await;
        device.send(message).await;
        device.expect_close(CloseReason::Malformed).await;
    }
    let mut device = Device::connect(&ada, "device01").await;
    let huge = " ".repeat(2 * 1024 * 1024);
    device.send(Message::text(huge)).await;
    device.expect_close(CloseReason::TooLarge).await;
}

#[tokio::test]
async fn a_device_that_comes_back_takes_the_place_of_its_old_connection() {
    let ada = person();
    let mut before = Device::connect(&ada, "device01").await;
    let mut other = Device::connect(&ada, "device02").await;
    let mut now = Device::connect(&ada, "device01").await;
    before.expect_close(CloseReason::Replaced).await;
    now.set(1, "a", json!(1)).await;
    now.expect_changed("a", Some(json!(1)), Some(1)).await;
    other.expect_changed("a", Some(json!(1)), None).await;
}

#[tokio::test]
async fn one_person_cannot_take_up_all_the_room() {
    let (ada, bob) = (person(), person());
    let team = WORLD.clerk.add_organization("Team");
    WORLD.clerk.join(&ada, &team);
    WORLD.clerk.join(&bob, &team);
    let mut devices = Vec::new();
    for number in 0..32 {
        devices.push(Device::connect(&ada, &format!("device{number:02}")).await);
    }
    let token = WORLD.clerk.token(&ada);
    assert_eq!(knock(&token, "device32").await.err(), Some(429));
    Device::connect(&bob, "device01").await;
}

#[tokio::test]
async fn a_sign_in_has_to_be_proven_again_after_a_while() {
    let ada = person();
    let soon = WORLD
        .clerk
        .token_with(&ada, |_, claims| claims.exp = claims.iat + 4);
    let mut short = Device::connect_with(&soon, "device01").await;
    let mut silent = Device::connect_with(&soon, "device02").await;
    let mut other = Device::connect(&ada, "device03").await;
    sleep(Duration::from_secs(5)).await;

    short.set(1, "a", json!(1)).await;
    short.expect_close(CloseReason::Expired).await;
    other.set(1, "b", json!(2)).await;
    other.expect_changed("b", Some(json!(2)), Some(1)).await;
    silent.expect_close(CloseReason::Expired).await;
    assert_eq!(
        Device::connect(&ada, "device01").await.settings,
        settings([("b", json!(2))])
    );
}

/// Clerk is one for all tests, so what slows it down or stops it is in one test, on a relay of its
/// own.
#[tokio::test]
async fn trouble_at_clerk_does_not_make_a_second_organization() {
    let clerk = Clerk::start();
    let vars = clerk.vars();
    let vars: Vec<_> = vars
        .iter()
        .map(|(name, value)| (*name, value.as_str()))
        .collect();
    let state = concat!(env!("CARGO_TARGET_TMPDIR"), "/trouble");
    LazyLock::force(&WORLD);
    let relay = Relay::start(state, &vars);
    let ada = clerk.add_person(Some("Ada"), None);
    let connect = async |device: &str| {
        let mut request = format!("ws://{}{ORGANIZATION_PATH}", relay.host)
            .into_client_request()
            .expect("the URL is right");
        let token = format!("Bearer {}", clerk.token(&ada));
        let headers = request.headers_mut();
        headers.insert("Authorization", token.parse().expect("it fits"));
        headers.insert(DEVICE_HEADER, device.parse().expect("it fits"));
        match connect_async(request).await {
            Ok((_, response)) => response.status().as_u16(),
            Err(tungstenite::Error::Http(response)) => response.status().as_u16(),
            Err(error) => panic!("{error}"),
        }
    };
    clerk.be_down(true);
    assert_eq!(connect("device01").await, 502);
    clerk.be_down(false);
    clerk.be_slow(true);
    assert_eq!(connect("device01").await, 101);
    assert_eq!(connect("device02").await, 101);
    assert_eq!(clerk.organizations_of(&ada).len(), 1);
}
