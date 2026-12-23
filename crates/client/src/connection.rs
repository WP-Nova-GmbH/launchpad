use std::{convert::Infallible, sync::Arc, time::Duration};

use futures_util::{SinkExt, StreamExt};
use relay_protocol::{
    CloseReason, PING, PING_INTERVAL,
    organization::{DEVICE_HEADER, ORGANIZATION_PATH, Update},
};
use tokio::{
    net::TcpStream,
    time::{Instant, MissedTickBehavior, interval, sleep, timeout},
};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{self, Message, client::IntoClientRequest},
};
use tracing::warn;
use url::Url;

use crate::{
    Shared,
    account::{Account, NotRenewed, Session},
    keep,
    keeper::Keeper,
};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// How long to wait for the relay before giving up on a connection.
const PATIENCE: Duration = Duration::from_secs(15);
/// How long to wait before trying again, at most.
const MAX_PAUSE: Duration = Duration::from_secs(30);

/// Why there is no connection.
enum Lost {
    /// The relay does not accept the access token.
    Denied,
    /// The relay wants to check the sign-in again.
    Expired,
    Trouble(String),
}

/// Keeps a connection to the organization, whatever happens to the network. Returns when the
/// person has been signed out.
pub async fn stay_connected(
    shared: &Arc<Shared>,
    account: &Account,
    keeper: &Keeper,
    session: &mut Session,
) {
    let mut failures = 0;
    // A new access token that is denied as well does not get better by getting another.
    let mut was_denied = false;
    loop {
        if !session.is_fresh() {
            match account.renew(session).await {
                Ok(()) => keep(shared, keeper, session).await,
                Err(NotRenewed::SignedOut) => return,
                Err(NotRenewed::Trouble) => {
                    failures += 1;
                    pause(failures).await;
                    continue;
                }
            }
        }
        let lost = match connect(shared, session).await {
            Ok(socket) => {
                let Err(lost) = talk(shared, socket, || {
                    failures = 0;
                    was_denied = false;
                })
                .await;
                shared.update(|state| state.connected = false);
                lost
            }
            Err(lost) => lost,
        };
        match lost {
            Lost::Expired if failures == 0 => failures = 1,
            Lost::Denied if !was_denied => {
                was_denied = true;
                match account.renew(session).await {
                    Ok(()) => keep(shared, keeper, session).await,
                    Err(NotRenewed::SignedOut) => return,
                    Err(NotRenewed::Trouble) => pause(1).await,
                }
            }
            Lost::Expired | Lost::Denied => {
                failures += 1;
                pause(failures).await;
            }
            Lost::Trouble(what) => {
                warn!("no connection: {what}");
                failures += 1;
                pause(failures).await;
            }
        }
    }
}

/// Waits longer after each failure, and not always equally long, so that not everyone comes back
/// at the same moment.
async fn pause(failures: u32) {
    let longest = Duration::from_millis(500 << failures.min(6)).min(MAX_PAUSE);
    let random = getrandom::u32().unwrap_or_default();
    sleep(longest.mul_f64(0.5 + f64::from(random) / f64::from(u32::MAX) / 2.0)).await;
}

async fn connect(shared: &Shared, session: &Session) -> Result<Socket, Lost> {
    let trouble = |what: String| Lost::Trouble(what);
    let mut request = address(&shared.relay)
        .into_client_request()
        .map_err(|error| trouble(error.to_string()))?;
    let device = shared.state().store.device().to_owned();
    for (name, value) in [
        ("Authorization", format!("Bearer {}", session.access_token)),
        (DEVICE_HEADER, device),
    ] {
        let value = value.parse().map_err(|_| trouble(format!("bad {name}")))?;
        request.headers_mut().insert(name, value);
    }
    match timeout(PATIENCE, connect_async(request)).await {
        Ok(Ok((socket, _))) => Ok(socket),
        Ok(Err(tungstenite::Error::Http(response))) if response.status() == 401 => {
            Err(Lost::Denied)
        }
        Ok(Err(tungstenite::Error::Http(response))) => {
            let body = response.body().as_deref().unwrap_or_default();
            let body = String::from_utf8_lossy(body);
            Err(trouble(format!("{} {}", response.status(), body.trim())))
        }
        Ok(Err(error)) => Err(trouble(error.to_string())),
        Err(_) => Err(trouble("the relay does not answer".to_owned())),
    }
}

fn address(relay: &Url) -> String {
    let relay = relay.as_str().trim_end_matches('/');
    // `http` becomes `ws` and `https` becomes `wss`.
    format!("{}{ORGANIZATION_PATH}", relay.replacen("http", "ws", 1))
}

/// Exchanges changes until the connection is lost.
async fn talk(
    shared: &Shared,
    mut socket: Socket,
    on_welcome: impl FnOnce(),
) -> Result<Infallible, Lost> {
    let trouble = |what: &str| Err(Lost::Trouble(what.to_owned()));
    match timeout(PATIENCE, next(&mut socket)).await {
        Ok(Ok(Some(update @ Update::Welcome { .. }))) => {
            shared.update(|state| state.receive(update));
        }
        Ok(Ok(_)) => return trouble("the relay did not say hello"),
        Ok(Err(lost)) => return Err(lost),
        Err(_) => return trouble("the relay says nothing"),
    }
    on_welcome();
    let mut sent = 0;
    let mut heard = Instant::now();
    let mut pings = interval(PING_INTERVAL);
    // After the computer was asleep, one is enough.
    pings.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let mut checks = interval(PING_INTERVAL / 6);
    loop {
        let changes = shared.state().unsent(sent);
        for change in changes {
            sent = change.number;
            let Ok(text) = serde_json::to_string(&change) else {
                continue;
            };
            send(&mut socket, text).await?;
        }
        tokio::select! {
            update = next(&mut socket) => {
                heard = Instant::now();
                match update {
                    Ok(Some(update)) => shared.update(|state| state.receive(update)),
                    Ok(None) => {}
                    Err(lost) => return Err(lost),
                }
            }
            () = shared.changed.notified() => {}
            _ = pings.tick() => send(&mut socket, PING.to_owned()).await?,
            _ = checks.tick() => {
                if heard.elapsed() > PING_INTERVAL + PATIENCE {
                    return trouble("the relay went silent");
                }
            }
        }
    }
}

async fn send(socket: &mut Socket, text: String) -> Result<(), Lost> {
    match timeout(PATIENCE, socket.send(Message::text(text))).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(error)) => Err(Lost::Trouble(error.to_string())),
        Err(_) => Err(Lost::Trouble("the relay takes nothing".to_owned())),
    }
}

/// The next update, or nothing if it was only a sign of life.
async fn next(socket: &mut Socket) -> Result<Option<Update>, Lost> {
    match socket.next().await {
        // A later relay may say things that we don't know yet. The next welcome has everything.
        Some(Ok(Message::Text(text))) => Ok(serde_json::from_str(&text).ok()),
        Some(Ok(Message::Close(frame))) => {
            let reason = frame.and_then(|frame| CloseReason::from_code(frame.code.into()));
            Err(match reason {
                Some(CloseReason::Expired) => Lost::Expired,
                other => Lost::Trouble(format!("the relay hung up: {other:?}")),
            })
        }
        Some(Ok(_)) => Ok(None),
        Some(Err(error)) => Err(Lost::Trouble(error.to_string())),
        None => Err(Lost::Trouble("the connection ended".to_owned())),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_address_is_that_of_the_relay() {
        for (relay, address) in [
            (
                "https://relay.example.com",
                "wss://relay.example.com/v1/organization",
            ),
            (
                "http://127.0.0.1:8787/",
                "ws://127.0.0.1:8787/v1/organization",
            ),
        ] {
            assert_eq!(super::address(&relay.parse().expect("a URL")), address);
        }
    }
}
