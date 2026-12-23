//! The relay, a Cloudflare Worker.
//!
//! It checks incoming connections and hands each to the [`Launchpad`](launchpad::Launchpad) or the
//! [`Organization`](organization::Organization) it is for. What is said on them is described in
//! [`relay_protocol`].

mod clerk;
mod home;
mod launchpad;
mod organization;
mod socket;

use std::{net::IpAddr, time::Duration};

use relay_protocol::{
    CHALLENGE_PATH, CloseReason, LaunchpadId, Role,
    organization::{DEVICE_HEADER, ORGANIZATION_PATH, SIGN_IN_PATH, is_device},
};
use worker::{
    Context, Env, Error, Headers, Request, RequestInit, Response, Result, Url, WebSocketPair, event,
};

use crate::{clerk::Clerk, organization::Arrival, socket::now};

/// How long a device can stay connected before its sign-in is checked again. Someone who leaves an
/// organization can read along until then.
const SIGN_IN_LIFETIME: Duration = Duration::from_secs(60 * 60);

#[event(fetch)]
async fn fetch(request: Request, env: Env, _context: Context) -> Result<Response> {
    let url = request.url()?;
    match url.path() {
        "/" => Response::ok("Launchpad relay\n"),
        CHALLENGE_PATH => Response::ok(now().to_string()),
        SIGN_IN_PATH => match Clerk::from_env(&env) {
            Some(clerk) => Response::from_json(clerk.sign_in()),
            None => Response::error("This relay is not set up for signing in", 404),
        },
        ORGANIZATION_PATH => match refusal(&request, &env).await? {
            Some(refusal) => Ok(refusal),
            None => connect_to_organization(&request, &env).await,
        },
        path => match Role::from_path(path) {
            Some((launchpad, role)) => match refusal(&request, &env).await? {
                Some(refusal) => Ok(refusal),
                None => connect_to_launchpad(request, &env, launchpad, role).await,
            },
            None => Response::error("Not found", 404),
        },
    }
}

/// Turns away whatever is not a connection, or comes from someone who makes too many.
async fn refusal(request: &Request, env: &Env) -> Result<Option<Response>> {
    if !header(request, "Upgrade")?.eq_ignore_ascii_case("websocket") {
        return Response::error("Connect with a WebSocket", 426).map(Some);
    }
    let caller = Caller::of(request)?;
    let is_within =
        async |limit, key| Ok::<_, Error>(env.rate_limiter(limit)?.limit(key).await?.success);
    // In this order, so that a caller who is refused does not use up what its neighbors have left.
    if is_within("CALLERS", caller.address).await? && is_within("NETWORKS", caller.network).await? {
        return Ok(None);
    }
    Response::error("Too many connections, try again in a minute", 429).map(Some)
}

async fn connect_to_launchpad(
    request: Request,
    env: &Env,
    launchpad: LaunchpadId,
    role: Role,
) -> Result<Response> {
    let authorization = header(&request, "Authorization")?;
    if role == Role::Server && !launchpad.authorized(&authorization, &host(&request.url()?), now())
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

/// Connects a device to the organization of the person who signed in on it.
async fn connect_to_organization(request: &Request, env: &Env) -> Result<Response> {
    let Some(clerk) = Clerk::from_env(env) else {
        return Response::error("This relay is not set up for signing in", 404);
    };
    let device = header(request, DEVICE_HEADER)?;
    if !is_device(&device) {
        return Response::error("The device has no proper ID", 400);
    }
    let authorization = header(request, "Authorization")?;
    let token = authorization.strip_prefix("Bearer ").unwrap_or_default();
    let Ok(proof) = clerk.check(token).await else {
        return Response::error("Could not check the sign-in, try again later", 502);
    };
    let Some(proof) = proof else {
        return Response::error("Sign in again", 401);
    };
    let mut member = env
        .durable_object("HOMES")?
        .get_by_name(&proof.person)?
        .fetch_with_str(&format!("https://home/{}", proof.person))
        .await?;
    if member.status_code() != 200 {
        return Response::error("Could not open the organization, try again later", 502);
    }
    let lifetime = u64::try_from(SIGN_IN_LIFETIME.as_millis()).unwrap_or(u64::MAX);
    let arrival = Arrival {
        member: member.json().await?,
        device,
        until: (proof.until.saturating_mul(1000)).min(now() + lifetime),
    };
    let headers = Headers::new();
    headers.set("Upgrade", "websocket")?;
    let mut init = RequestInit::new();
    init.with_headers(headers);
    env.durable_object("ORGANIZATIONS")?
        .get_by_name(&arrival.member.organization.id)?
        .fetch_with_request(Request::new_with_init(&arrival.url()?, &init)?)
        .await
}

fn header(request: &Request, name: &str) -> Result<String> {
    Ok(request.headers().get(name)?.unwrap_or_default())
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
