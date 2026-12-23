//! Runs the relay in Cloudflare's local runtime and connects to it like a server and its apps do.
//! Needs Node, for Cloudflare's `wrangler`.

#![allow(
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::panic,
    reason = "a test that panics has failed, and that is all"
)]

mod common;

use std::time::Duration;

use common::{App, Server, get, key, launchpad, relay, upgrade_status};
use relay_protocol::{CloseReason, MAX_APPS, MAX_PAYLOAD, PING, PONG, Role, ToRelay, ToServer};
use tokio::time::sleep;

#[tokio::test]
async fn an_app_and_a_server_talk_to_each_other() {
    let mut server = Server::connect(&key(1)).await;
    let mut app = App::connect(&key(1)).await;
    let id = server.expect_app().await;

    let everything: Vec<u8> = (0..=255).collect();
    let largest = vec![7; MAX_PAYLOAD];
    for payload in [&b"hello"[..], b"", &everything, &largest] {
        app.send(payload).await;
        server.expect(ToServer::Message(id, payload)).await;
        server.send(ToRelay::Message(id, payload)).await;
        app.expect(payload).await;
    }
}

#[tokio::test]
async fn messages_arrive_in_the_order_they_were_sent() {
    let mut server = Server::connect(&key(2)).await;
    let mut app = App::connect(&key(2)).await;
    let id = server.expect_app().await;

    for number in 0..500_u32 {
        app.send(&number.to_be_bytes()).await;
        server
            .send(ToRelay::Message(id, &number.to_be_bytes()))
            .await;
    }
    for number in 0..500_u32 {
        server
            .expect(ToServer::Message(id, &number.to_be_bytes()))
            .await;
        app.expect(&number.to_be_bytes()).await;
    }
}

#[tokio::test]
async fn apps_do_not_see_each_others_messages() {
    let mut server = Server::connect(&key(3)).await;
    let mut first = App::connect(&key(3)).await;
    let first_id = server.expect_app().await;
    let mut second = App::connect(&key(3)).await;
    let second_id = server.expect_app().await;
    assert_ne!(first_id, second_id);

    server.send(ToRelay::Message(second_id, b"second")).await;
    server.send(ToRelay::Message(first_id, b"first")).await;
    first.expect(b"first").await;
    second.expect(b"second").await;

    second.send(b"from the second").await;
    server
        .expect(ToServer::Message(second_id, b"from the second"))
        .await;
}

#[tokio::test]
async fn launchpads_do_not_see_each_others_apps() {
    let mut one = Server::connect(&key(4)).await;
    let mut other = Server::connect(&key(5)).await;
    let mut app = App::connect(&key(4)).await;
    let id = one.expect_app().await;

    // The other Launchpad tries to reach an app that is not its own.
    other.send(ToRelay::Message(id, b"stolen")).await;
    other.send(ToRelay::Close(id)).await;
    other.expect_alive().await;
    one.send(ToRelay::Message(id, b"mine")).await;
    app.expect(b"mine").await;
}

#[tokio::test]
async fn an_app_hears_that_the_launchpad_is_offline() {
    App::connect(&key(6))
        .await
        .expect_close(CloseReason::Offline)
        .await;
}

#[tokio::test]
async fn a_server_that_has_not_proven_itself_gets_no_apps() {
    let mut claim = Server::claim(&key(7)).await;
    App::connect(&key(7))
        .await
        .expect_close(CloseReason::Offline)
        .await;
    // Speaking out of turn ends the attempt.
    claim
        .send(ToRelay::Close(relay_protocol::ConnectionId(1)))
        .await;
    claim.expect_close(CloseReason::Unproven).await;
}

#[tokio::test]
async fn nobody_else_can_pose_as_the_server() {
    let mut server = Server::connect(&key(8)).await;

    let mut impostor = Server::claim(&key(8)).await;
    impostor.answer(&key(9), &relay().host).await;
    impostor.expect_close(CloseReason::Unproven).await;

    // An answer that was made for another relay.
    let mut passed_on = Server::claim(&key(8)).await;
    passed_on.answer(&key(8), "relay.example").await;
    passed_on.expect_close(CloseReason::Unproven).await;

    let mut app = App::connect(&key(8)).await;
    let id = server.expect_app().await;
    app.send(b"still here").await;
    server.expect(ToServer::Message(id, b"still here")).await;
}

#[tokio::test]
async fn an_unanswered_challenge_runs_out() {
    let mut claim = Server::claim(&key(10)).await;
    sleep(Duration::from_secs(9)).await;
    claim.expect_close(CloseReason::Unproven).await;
}

#[tokio::test]
async fn a_server_hears_when_an_app_leaves() {
    let mut server = Server::connect(&key(11)).await;
    let app = App::connect(&key(11)).await;
    let id = server.expect_app().await;
    app.leave().await;
    server.expect(ToServer::Closed(id)).await;

    // And when it vanishes without a goodbye.
    let app = App::connect(&key(11)).await;
    let id = server.expect_app().await;
    drop(app);
    server.expect(ToServer::Closed(id)).await;

    // Writing to it is not an error: the message may have been on its way already.
    server.send(ToRelay::Message(id, b"too late")).await;
    server.expect_alive().await;
}

#[tokio::test]
async fn a_server_can_end_an_apps_connection() {
    let mut server = Server::connect(&key(12)).await;
    let mut app = App::connect(&key(12)).await;
    let id = server.expect_app().await;
    server.send(ToRelay::Close(id)).await;
    app.expect_close(CloseReason::Refused).await;
    // It knows already, so it is not told.
    server.expect_alive().await;
}

#[tokio::test]
async fn apps_hear_when_the_server_leaves() {
    let mut server = Server::connect(&key(13)).await;
    let mut first = App::connect(&key(13)).await;
    let mut second = App::connect(&key(13)).await;
    server.expect_app().await;
    server.expect_app().await;
    drop(server);
    first.expect_close(CloseReason::Offline).await;
    second.expect_close(CloseReason::Offline).await;
}

#[tokio::test]
async fn a_server_that_comes_back_takes_over() {
    let mut before = Server::connect(&key(14)).await;
    let mut app = App::connect(&key(14)).await;
    before.expect_app().await;

    let mut after = Server::connect(&key(14)).await;
    before.expect_close(CloseReason::Replaced).await;
    app.expect_close(CloseReason::Offline).await;

    let mut app = App::connect(&key(14)).await;
    let id = after.expect_app().await;
    app.send(b"hello again").await;
    after.expect(ToServer::Message(id, b"hello again")).await;
}

#[tokio::test]
async fn messages_outside_the_protocol_end_the_connection() {
    let mut server = Server::connect(&key(15)).await;

    let mut app = App::connect(&key(15)).await;
    let id = server.expect_app().await;
    app.send(&vec![0; MAX_PAYLOAD + 1]).await;
    app.expect_close(CloseReason::TooLarge).await;
    server.expect(ToServer::Closed(id)).await;

    let mut app = App::connect(&key(15)).await;
    let id = server.expect_app().await;
    app.send_text("hello").await;
    app.expect_close(CloseReason::Malformed).await;
    server.expect(ToServer::Closed(id)).await;

    let mut app = App::connect(&key(15)).await;
    let id = server.expect_app().await;
    server
        .send(ToRelay::Message(id, &vec![0; MAX_PAYLOAD + 1]))
        .await;
    server.expect_close(CloseReason::TooLarge).await;
    app.expect_close(CloseReason::Offline).await;

    let mut server = Server::connect(&key(15)).await;
    server.send_raw(&[99]).await;
    server.expect_close(CloseReason::Malformed).await;
}

#[tokio::test]
async fn one_launchpad_takes_a_limited_number_of_apps() {
    let mut server = Server::connect(&key(16)).await;
    let mut apps = Vec::new();
    for _ in 0..MAX_APPS {
        let app = App::connect(&key(16)).await;
        apps.push((app, server.expect_app().await));
    }
    App::connect(&key(16))
        .await
        .expect_close(CloseReason::Full)
        .await;

    let (app, id) = apps.pop().expect("there are apps");
    app.leave().await;
    server.expect(ToServer::Closed(id)).await;
    let _app = App::connect(&key(16)).await;
    server.expect_app().await;
}

#[tokio::test]
async fn pings_are_answered() {
    let mut server = Server::connect(&key(17)).await;
    let mut app = App::connect(&key(17)).await;
    server.expect_app().await;
    app.send_text(PING).await;
    app.expect_text(PONG).await;
    server.expect_alive().await;
}

/// Cloudflare puts a quiet Launchpad to sleep after about ten seconds.
#[tokio::test]
async fn connections_outlive_a_quiet_time() {
    let mut server = Server::connect(&key(18)).await;
    let mut app = App::connect(&key(18)).await;
    let id = server.expect_app().await;
    sleep(Duration::from_secs(20)).await;
    app.send(b"awake?").await;
    server.expect(ToServer::Message(id, b"awake?")).await;
    server.send(ToRelay::Message(id, b"awake")).await;
    app.expect(b"awake").await;
}

#[tokio::test]
#[ignore = "takes 100 seconds"]
async fn silent_connections_are_ended() {
    let mut server = Server::connect(&key(19)).await;
    let mut silent = App::connect(&key(19)).await;
    let silent_id = server.expect_app().await;
    let mut pinging = App::connect(&key(19)).await;
    let pinging_id = server.expect_app().await;
    for _ in 0..5 {
        sleep(Duration::from_secs(20)).await;
        server.expect_alive().await;
        pinging.send_text(PING).await;
        pinging.expect_text(PONG).await;
    }

    // Checked whenever someone connects.
    let _app = App::connect(&key(19)).await;
    silent.expect_close(CloseReason::Silent).await;
    server.expect(ToServer::Closed(silent_id)).await;
    server.expect_app().await;
    server.send(ToRelay::Message(pinging_id, b"stay")).await;
    pinging.expect(b"stay").await;
}

#[tokio::test]
async fn other_requests_are_refused() {
    let app = Role::App.path(&launchpad(&key(20)));
    assert_eq!(get("/").await, 200);
    assert_eq!(get("/anything").await, 404);
    assert_eq!(get("/v1/not-a-launchpad/app").await, 404);
    assert_eq!(get(&app).await, 426);
}

#[tokio::test]
async fn one_caller_cannot_connect_without_end() {
    // The first 64 bits are what counts for IPv6.
    let mut refused = 0;
    for number in 0..150 {
        let address = format!("2001:db8:1:1::{number:x}");
        refused += u32::from(upgrade_status(&key(21), &address).await == 429);
    }
    assert!(refused > 0, "none of 150 connections were refused");
    assert_eq!(upgrade_status(&key(21), "2001:db8:1:2::1").await, 101);
}
