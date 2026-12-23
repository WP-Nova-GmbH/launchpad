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

use common::{App, Server, challenge, get, key, knock, launchpad, new_address, relay, sign};
use relay_protocol::{
    CloseReason, MAX_APPS, MAX_PAYLOAD, MAX_QUEUED, MAX_WAITING, MAX_WAITING_PAYLOAD, PING, PONG,
    Role, ToRelay, ToServer, organization::SIGN_IN_PATH,
};
use tokio::time::sleep;

#[tokio::test]
async fn a_relay_without_clerk_says_so() {
    assert_eq!(get(SIGN_IN_PATH).await, 404);
}

#[tokio::test]
async fn an_app_and_a_server_talk_to_each_other() {
    let mut server = Server::connect(&key(1)).await;
    let mut app = App::connect(&key(1)).await;
    let id = server.expect_app().await;
    app.send(b"it is me").await;
    server.expect(ToServer::Message(id, b"it is me")).await;
    server.send(ToRelay::Accept(id)).await;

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
    let id = server.accept_app().await;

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
    let first_id = server.accept_app().await;
    let mut second = App::connect(&key(3)).await;
    let second_id = server.accept_app().await;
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
    let id = one.accept_app().await;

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
async fn nobody_else_can_pose_as_the_server() {
    let mut server = Server::connect(&key(8)).await;

    let (host, now) = (relay().host.as_str(), challenge().await);
    for wrong in [
        String::new(),
        sign(&key(9), host, now),
        sign(&key(8), "relay.example", now),
        sign(&key(8), host, now - 61_000),
        sign(&key(8), host, now + 120_000),
    ] {
        let status = knock(Role::Server, &key(8), &new_address(), &wrong).await;
        assert_eq!(status, 401, "{wrong}");
    }

    let mut app = App::connect(&key(8)).await;
    let id = server.accept_app().await;
    app.send(b"still here").await;
    server.expect(ToServer::Message(id, b"still here")).await;
}

#[tokio::test]
async fn a_late_or_copied_login_does_not_push_out_the_server() {
    let earlier = sign(&key(27), &relay().host, challenge().await - 1000);
    let mut server = Server::connect(&key(27)).await;
    let status = knock(Role::Server, &key(27), &new_address(), &earlier).await;
    assert_eq!(status, 409);
    server.expect_alive().await;

    let copied = sign(&key(27), &relay().host, challenge().await + 1000);
    let mut newer = Server::connect_with(&key(27), &copied).await;
    server.expect_close(CloseReason::Replaced).await;
    let status = knock(Role::Server, &key(27), &new_address(), &copied).await;
    assert_eq!(status, 409);
    newer.expect_alive().await;
}

#[tokio::test]
async fn one_network_cannot_take_all_the_room() {
    let mut server = Server::connect(&key(28)).await;
    let mut neighbors = Vec::new();
    // From different parts of the network, to stay below the limit per minute.
    for number in 0..128 {
        let address = format!("2001:db8:3:{number:x}::1");
        let app = App::connect_from(&key(28), &address).await;
        neighbors.push((app, server.accept_app().await));
    }
    let mut one_more = App::connect_from(&key(28), "2001:db8:3:ff::1").await;
    one_more.expect_close(CloseReason::Full).await;

    let _app = App::connect(&key(28)).await;
    server.accept_app().await;
}

#[tokio::test]
async fn strangers_leave_room_on_the_way_to_a_slow_server() {
    let mut server = Server::connect(&key(29)).await;
    let mut accepted = App::connect(&key(29)).await;
    let id = server.accept_app().await;
    server.expect_caught_up(&mut accepted, id).await;

    // The server does not read for now. All that the strangers may send is 20 MiB.
    let mut strangers = Vec::new();
    for _ in 0..320 {
        let mut stranger = App::connect(&key(29)).await;
        stranger.send(&vec![1; MAX_WAITING_PAYLOAD]).await;
        strangers.push(stranger);
    }
    let payload = vec![2; MAX_PAYLOAD];
    accepted.send(&payload).await;
    server
        .expect_among_others(ToServer::Message(id, &payload))
        .await;
}

#[tokio::test]
async fn an_app_can_send_little_before_it_is_accepted() {
    let mut server = Server::connect(&key(10)).await;
    let mut large = App::connect(&key(10)).await;
    let large_id = server.expect_app().await;
    let half = vec![1; MAX_WAITING_PAYLOAD / 2];
    for _ in 0..2 {
        large.send(&half).await;
        server.expect(ToServer::Message(large_id, &half)).await;
    }
    large.send(b"").await;
    large.expect_close(CloseReason::NotAccepted).await;
    server.expect(ToServer::Closed(large_id)).await;

    let mut many = App::connect(&key(10)).await;
    let many_id = server.expect_app().await;
    for _ in 0..64 {
        many.send(b"").await;
        server.expect(ToServer::Message(many_id, b"")).await;
    }
    many.send(b"").await;
    many.expect_close(CloseReason::NotAccepted).await;
}

#[tokio::test]
async fn strangers_make_way_for_newcomers() {
    let mut server = Server::connect(&key(22)).await;
    let mut accepted = App::connect(&key(22)).await;
    let accepted_id = server.accept_app().await;
    let mut strangers = Vec::new();
    for _ in 0..MAX_WAITING {
        let stranger = App::connect(&key(22)).await;
        strangers.push((stranger, server.expect_app().await));
        // So that it is clear which of them is the oldest.
        sleep(Duration::from_millis(2)).await;
    }

    let _newcomer = App::connect(&key(22)).await;
    let (oldest, oldest_id) = &mut strangers[0];
    oldest.expect_close(CloseReason::NotAccepted).await;
    server.expect(ToServer::Closed(*oldest_id)).await;
    server.accept_app().await;
    accepted.send(b"not affected").await;
    server
        .expect(ToServer::Message(accepted_id, b"not affected"))
        .await;
}

#[tokio::test]
async fn a_slow_app_does_not_hold_up_the_others() {
    let mut server = Server::connect(&key(23)).await;
    let mut slow = App::connect(&key(23)).await;
    let slow_id = server.accept_app().await;
    let mut other = App::connect(&key(23)).await;
    let other_id = server.accept_app().await;

    // It does not read, so all of this waits: first on the way, then in the relay.
    let payload = vec![1; MAX_PAYLOAD];
    for _ in 0..40 {
        server.send(ToRelay::Message(slow_id, &payload)).await;
    }
    server.expect(ToServer::Closed(slow_id)).await;
    server.send(ToRelay::Message(other_id, b"quick")).await;
    other.expect(b"quick").await;
    let read = slow.read_until_close(CloseReason::TooFast).await;
    assert!((MAX_QUEUED..40 * MAX_PAYLOAD).contains(&read), "{read}");
}

#[tokio::test]
async fn a_server_hears_when_an_app_leaves() {
    let mut server = Server::connect(&key(11)).await;
    let app = App::connect(&key(11)).await;
    let id = server.accept_app().await;
    app.leave().await;
    server.expect(ToServer::Closed(id)).await;

    // And when it vanishes without a goodbye.
    let app = App::connect(&key(11)).await;
    let id = server.accept_app().await;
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
    let id = server.accept_app().await;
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
    server.accept_app().await;
    server.accept_app().await;
    drop(server);
    first.expect_close(CloseReason::Offline).await;
    second.expect_close(CloseReason::Offline).await;
}

#[tokio::test]
async fn a_server_that_comes_back_takes_over() {
    let mut before = Server::connect(&key(14)).await;
    let mut app = App::connect(&key(14)).await;
    before.accept_app().await;

    let mut after = Server::connect(&key(14)).await;
    before.expect_close(CloseReason::Replaced).await;
    app.expect_close(CloseReason::Offline).await;

    let mut app = App::connect(&key(14)).await;
    let id = after.accept_app().await;
    app.send(b"hello again").await;
    after.expect(ToServer::Message(id, b"hello again")).await;
}

#[tokio::test]
async fn messages_outside_the_protocol_end_the_connection() {
    let mut server = Server::connect(&key(15)).await;

    let mut app = App::connect(&key(15)).await;
    let id = server.accept_app().await;
    app.send(&vec![0; MAX_PAYLOAD + 1]).await;
    app.expect_close(CloseReason::TooLarge).await;
    server.expect(ToServer::Closed(id)).await;

    let mut app = App::connect(&key(15)).await;
    let id = server.accept_app().await;
    app.send_text("hello").await;
    app.expect_close(CloseReason::Malformed).await;
    server.expect(ToServer::Closed(id)).await;

    let mut app = App::connect(&key(15)).await;
    let id = server.accept_app().await;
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
        apps.push((app, server.accept_app().await));
    }
    let (app, id) = &mut apps[0];
    server.expect_caught_up(app, *id).await;
    App::connect(&key(16))
        .await
        .expect_close(CloseReason::Full)
        .await;

    let (app, id) = apps.pop().expect("there are apps");
    app.leave().await;
    server.expect(ToServer::Closed(id)).await;
    let _app = App::connect(&key(16)).await;
    server.accept_app().await;
}

#[tokio::test]
async fn pings_are_answered() {
    let mut server = Server::connect(&key(17)).await;
    let mut app = App::connect(&key(17)).await;
    server.accept_app().await;
    app.send_text(PING).await;
    app.expect_text(PONG).await;
    server.expect_alive().await;
}

/// Cloudflare puts a quiet Launchpad to sleep after about ten seconds.
#[tokio::test]
async fn connections_outlive_a_quiet_time() {
    let mut server = Server::connect(&key(18)).await;
    let mut app = App::connect(&key(18)).await;
    let id = server.accept_app().await;
    sleep(Duration::from_secs(20)).await;
    app.send(b"awake?").await;
    server.expect(ToServer::Message(id, b"awake?")).await;
    server.send(ToRelay::Message(id, b"awake")).await;
    app.expect(b"awake").await;
}

#[tokio::test]
#[ignore = "takes 100 seconds"]
async fn silent_apps_are_ended() {
    let mut server = Server::connect(&key(19)).await;
    let mut silent = App::connect(&key(19)).await;
    let silent_id = server.accept_app().await;
    let mut pinging = App::connect(&key(19)).await;
    let pinging_id = server.accept_app().await;
    let mut talking = App::connect(&key(19)).await;
    let talking_id = server.accept_app().await;
    for _ in 0..5 {
        sleep(Duration::from_secs(20)).await;
        server.expect_alive().await;
        pinging.send_text(PING).await;
        pinging.expect_text(PONG).await;
        talking.send(b"no time to ping").await;
        server
            .expect(ToServer::Message(talking_id, b"no time to ping"))
            .await;
    }

    // Checked whenever someone connects.
    let _app = App::connect(&key(19)).await;
    silent.expect_close(CloseReason::Silent).await;
    server.expect(ToServer::Closed(silent_id)).await;
    server.accept_app().await;
    for (app, id) in [(&mut pinging, pinging_id), (&mut talking, talking_id)] {
        server.send(ToRelay::Message(id, b"stay")).await;
        app.expect(b"stay").await;
    }
}

#[tokio::test]
#[ignore = "takes 100 seconds"]
async fn an_app_hears_that_the_server_went_silent() {
    let mut server = Server::connect(&key(24)).await;
    let mut app = App::connect(&key(24)).await;
    server.accept_app().await;
    for _ in 0..5 {
        sleep(Duration::from_secs(20)).await;
        app.send_text(PING).await;
        app.expect_text(PONG).await;
    }
    app.send(b"are you there?").await;
    app.expect_close(CloseReason::Offline).await;
    server.expect_close(CloseReason::Silent).await;
}

#[tokio::test]
#[ignore = "takes 40 seconds"]
async fn an_app_that_is_not_accepted_runs_out_of_time() {
    let mut server = Server::connect(&key(25)).await;
    let mut app = App::connect(&key(25)).await;
    let id = server.expect_app().await;
    sleep(Duration::from_secs(31)).await;
    let _next = App::connect(&key(25)).await;
    app.expect_close(CloseReason::NotAccepted).await;
    server.expect(ToServer::Closed(id)).await;
}

#[tokio::test]
async fn other_requests_are_refused() {
    let app = Role::App.path(&launchpad(&key(20)));
    assert_eq!(get("/").await, 200);
    assert_eq!(get("/anything").await, 404);
    assert_eq!(get("/v1/not-a-launchpad/app").await, 404);
    assert_eq!(get(&app).await, 426);
}

// Connections are counted by the minute. These tests make more than twice as many as are allowed,
// because they may run into the next minute.

#[tokio::test]
async fn one_caller_cannot_connect_without_end() {
    // The first 64 bits are what counts for IPv6.
    let mut refused = 0;
    for number in 0..241 {
        let address = format!("2001:db8:1:1::{number:x}");
        refused += u32::from(knock(Role::App, &key(21), &address, "").await == 429);
    }
    assert!(refused > 0, "none of 241 connections were refused");
    let neighbor = "2001:db8:1:2::1";
    assert_eq!(knock(Role::App, &key(21), neighbor, "").await, 101);
}

#[tokio::test]
async fn one_network_cannot_connect_without_end() {
    let mut refused = 0;
    for number in 0..2401 {
        let address = format!("2001:db8:2:{number:x}::1");
        refused += u32::from(knock(Role::App, &key(26), &address, "").await == 429);
    }
    assert!(refused > 0, "none of 2401 connections were refused");
}

#[tokio::test]
async fn a_refused_caller_does_not_use_up_its_networks_share() {
    let mut refused = 0;
    for _ in 0..2401 {
        refused += u32::from(knock(Role::App, &key(30), "2001:db8:4:1::1", "").await == 429);
    }
    assert!(refused > 2000, "only {refused} were refused");
    let neighbor = "2001:db8:4:2::1";
    assert_eq!(knock(Role::App, &key(30), neighbor, "").await, 101);
}
