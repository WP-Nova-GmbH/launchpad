//! The relay, a Cloudflare Worker.
//!
//! It checks incoming connections and hands each to the [`Launchpad`](launchpad::Launchpad) it asks
//! for. What is said on them is described in [`relay_protocol`].

mod launchpad;

use std::net::IpAddr;

use relay_protocol::{CHALLENGE_PATH, CloseReason, Role};
use worker::{Context, Date, Env, Request, Response, Result, Url, WebSocketPair, event};

#[event(fetch)]
async fn fetch(request: Request, env: Env, _context: Context) -> Result<Response> {
    let url = request.url()?;
    match url.path() {
        "/" => return Response::ok("Launchpad relay\n"),
        CHALLENGE_PATH => return Response::ok(Date::now().as_millis().to_string()),
        _ => {}
    }
    let Some((launchpad, role)) = Role::from_path(url.path()) else {
        return Response::error("Not found", 404);
    };
    let header = |name| Ok::<_, worker::Error>(request.headers().get(name)?.unwrap_or_default());
    if !header("Upgrade")?.eq_ignore_ascii_case("websocket") {
        return Response::error("Connect with a WebSocket", 426);
    }
    let caller = Caller::of(&request)?;
    // In this order, so that a caller who is refused does not use up what its neighbors have left.
    if !env
        .rate_limiter("CALLERS")?
        .limit(caller.address)
        .await?
        .success
        || !env
            .rate_limiter("NETWORKS")?
            .limit(caller.network)
            .await?
            .success
    {
        return Response::error("Too many connections, try again in a minute", 429);
    }
    if role == Role::Server
        && !launchpad.authorized(
            &header("Authorization")?,
            &host(&url),
            Date::now().as_millis(),
        )
    {
        return Response::error("This is not proof of being that Launchpad", 401);
    }
    let response = env
        .durable_object("LAUNCHPADS")?
        .get_by_name(&launchpad.to_string())?
        .fetch_with_request(request)
        .await?;
    match launchpad::refusal(&response)? {
        Some(reason) => close(reason),
        None => Ok(response),
    }
}

/// Who a connection counts for. One IPv6 customer has at least a /64 to connect from and often a
/// /48, so there are limits for both. For IPv4 they are the same.
struct Caller {
    address: String,
    network: String,
}

impl Caller {
    fn of(request: &Request) -> Result<Self> {
        let address = request.headers().get("CF-Connecting-IP")?;
        let address = address.unwrap_or_default();
        Ok(match address.parse() {
            Ok(IpAddr::V6(address)) => Self {
                address: format!("{:x}", address.to_bits() >> 64),
                network: format!("{:x}", address.to_bits() >> 80),
            },
            _ => Self {
                network: address.clone(),
                address,
            },
        })
    }
}

/// Turns an app away with a reason. As an HTTP status it would not reach an app in a web view.
fn close(reason: CloseReason) -> Result<Response> {
    let pair = WebSocketPair::new()?;
    pair.server.accept()?;
    pair.server
        .close(Some(reason.code()), Some(format!("{reason:?}")))?;
    Response::from_websocket(pair.client)
}

/// The relay's address as the caller dialed it.
fn host(url: &Url) -> String {
    let host = url.host_str().unwrap_or_default();
    match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_owned(),
    }
}
