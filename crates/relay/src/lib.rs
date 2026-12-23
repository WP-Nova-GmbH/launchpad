//! The relay, a Cloudflare Worker.
//!
//! It takes in connections and hands each to the [`Launchpad`](launchpad::Launchpad) it asks for.
//! What is said on them is described in [`relay_protocol`].

mod launchpad;

use std::net::IpAddr;

use relay_protocol::Role;
use worker::{Context, Env, Request, Response, Result, event};

#[event(fetch)]
async fn fetch(request: Request, env: Env, _context: Context) -> Result<Response> {
    let url = request.url()?;
    if url.path() == "/" {
        return Response::ok("Launchpad relay\n");
    }
    let Some((launchpad, _)) = Role::from_path(url.path()) else {
        return Response::error("Not found", 404);
    };
    let upgrade = request.headers().get("Upgrade")?.unwrap_or_default();
    if !upgrade.eq_ignore_ascii_case("websocket") {
        return Response::error("Connect with a WebSocket", 426);
    }
    let connections = env.rate_limiter("CONNECTIONS")?;
    if !connections.limit(caller(&request)?).await?.success {
        return Response::error("Too many connections, try again in a minute", 429);
    }
    env.durable_object("LAUNCHPADS")?
        .get_by_name(&launchpad.to_string())?
        .fetch_with_request(request)
        .await
}

/// Who to count a connection for. A single IPv6 customer has a whole /64 to connect from.
fn caller(request: &Request) -> Result<String> {
    let address = request
        .headers()
        .get("CF-Connecting-IP")?
        .unwrap_or_default();
    Ok(match address.parse() {
        Ok(IpAddr::V6(address)) => (address.to_bits() >> 64).to_string(),
        _ => address,
    })
}
