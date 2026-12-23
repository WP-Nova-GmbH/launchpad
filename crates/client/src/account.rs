use std::{
    collections::HashMap,
    net::Ipv4Addr,
    pin::Pin,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use axum::{
    Router,
    extract::{Query, State},
    http::header::{CACHE_CONTROL, REFERRER_POLICY},
    response::{Html, IntoResponse},
    routing::get,
};
use oauth2::{
    AsyncHttpClient, AuthUrl, AuthorizationCode, ClientId, CsrfToken, EndpointNotSet, EndpointSet,
    HttpRequest, HttpResponse, PkceCodeChallenge, RedirectUrl, RefreshToken, RequestTokenError,
    Scope, TokenResponse, TokenUrl,
    basic::{BasicClient, BasicErrorResponseType, BasicTokenResponse},
};
use relay_protocol::organization::{SIGN_IN_PATH, SignIn};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use tokio::{
    net::TcpListener,
    sync::{mpsc, oneshot},
    time::timeout,
};
use tracing::warn;
use url::Url;

use crate::{Problem, Shared, is_safe};

/// Where the browser goes after signing in. The sign-in service has to know it, to the letter.
pub const REDIRECT: &str = "http://127.0.0.1:34340/callback";
const PORT: u16 = 34340;

/// How long before its end an access token is renewed.
const MARGIN: Duration = Duration::from_secs(5 * 60);

/// Signs people in and keeps them signed in, with OAuth 2 and PKCE.
pub struct Account {
    shared: Arc<Shared>,
    http: Http,
}

/// Proof that someone is signed in.
#[derive(Serialize, Deserialize)]
pub struct Session {
    client_id: String,
    endpoints: Endpoints,
    pub access_token: String,
    /// Works once. Using it again ends the sign-in.
    refresh_token: String,
    /// When the access token stops working, in seconds since 1970.
    until: u64,
}

/// What we need of the sign-in service's description of itself.
#[derive(Serialize, Deserialize)]
struct Endpoints {
    issuer: String,
    authorization_endpoint: Url,
    token_endpoint: Url,
    revocation_endpoint: Option<Url>,
}

/// Why a sign-in could not be renewed.
pub enum NotRenewed {
    /// It is over, and only the person can change that.
    SignedOut,
    /// Worth another try later.
    Trouble,
}

type Service =
    BasicClient<EndpointSet, EndpointNotSet, EndpointNotSet, EndpointNotSet, EndpointSet>;

impl Session {
    /// Whether the access token still works for a while.
    pub fn is_fresh(&self) -> bool {
        self.until > seconds_since_1970() + MARGIN.as_secs()
    }

    fn new(client_id: String, endpoints: Endpoints, token: &BasicTokenResponse) -> Option<Self> {
        Some(Self {
            client_id,
            endpoints,
            access_token: token.access_token().secret().clone(),
            refresh_token: token.refresh_token()?.secret().clone(),
            until: end_of(token),
        })
    }

    fn service(&self) -> Service {
        service(&self.client_id, &self.endpoints)
    }
}

impl Account {
    pub fn new(shared: &Arc<Shared>) -> Self {
        Self {
            shared: Arc::clone(shared),
            http: Http(shared.http.clone()),
        }
    }

    /// Signs someone in with the browser. Waits for them as long as it takes. No problem means that
    /// they changed their mind.
    pub async fn sign_in(&self) -> Result<Session, Option<Problem>> {
        let failed = || Some(Problem::SignInFailed);
        let SignIn { issuer, client_id } = self.sign_in_service().await?;
        let issuer_url: Url = issuer.parse().map_err(|_| failed())?;
        if !is_safe(&issuer_url) {
            return Err(failed());
        }
        let description = format!("{issuer}/.well-known/oauth-authorization-server");
        let endpoints: Endpoints = self
            .fetch(description.parse().map_err(|_| failed())?)
            .await?;
        if endpoints.issuer != issuer
            || !is_safe(&endpoints.authorization_endpoint)
            || !is_safe(&endpoints.token_endpoint)
            || !endpoints.revocation_endpoint.iter().all(is_safe)
        {
            return Err(failed());
        }

        let service = service(&client_id, &endpoints);
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, PORT)).await;
        let listener = listener.map_err(|_| Problem::PortInUse)?;
        let (challenge, verifier) = PkceCodeChallenge::new_random_sha256();
        let (page, state) = service
            .authorize_url(CsrfToken::new_random)
            .add_scope(Scope::new("openid".to_owned()))
            .add_scope(Scope::new("offline_access".to_owned()))
            .set_pkce_challenge(challenge)
            .url();
        (self.shared.browser)(&page).map_err(|error| {
            warn!("can't open the browser: {error}");
            Problem::NoBrowser
        })?;

        let mut returns = Returns::listen(listener);
        let (result, page) = loop {
            let (answer, page) = returns.next().await.ok_or_else(failed)?;
            let of_service = |name| answer.get(name).map(String::as_str);
            // Any page can send the browser here. What did not start with us is not for us.
            if of_service("state") != Some(state.secret())
                || of_service("iss").is_some_and(|by| by != issuer)
            {
                let _ = page.send(Outcome::Unknown);
                continue;
            }
            match (of_service("code"), of_service("error")) {
                (Some(code), None) => break (Ok(code.to_owned()), page),
                (_, Some("access_denied")) => break (Err(None), page),
                (_, error) => {
                    warn!("the sign-in service says {error:?}");
                    break (Err(failed()), page);
                }
            }
        };
        let session = match result {
            Ok(code) => {
                let token = service
                    .exchange_code(AuthorizationCode::new(code))
                    .set_pkce_verifier(verifier)
                    .request_async(&self.http)
                    .await;
                token
                    .inspect_err(|error| warn!("no access token: {error}"))
                    .ok()
                    .and_then(|token| Session::new(client_id, endpoints, &token))
                    .ok_or_else(failed)
            }
            Err(problem) => Err(problem),
        };
        let _ = page.send(match &session {
            Ok(_) => Outcome::SignedIn,
            Err(None) => Outcome::Cancelled,
            Err(Some(_)) => Outcome::Failed,
        });
        returns.finish().await;
        session
    }

    /// Gets a new access token. The session has to be saved after this, before anything else.
    pub async fn renew(&self, session: &mut Session) -> Result<(), NotRenewed> {
        let refresh_token = RefreshToken::new(session.refresh_token.clone());
        let service = session.service();
        let token = service
            .exchange_refresh_token(&refresh_token)
            .request_async(&self.http)
            .await;
        match token {
            Ok(token) => {
                session
                    .access_token
                    .clone_from(token.access_token().secret());
                session.until = end_of(&token);
                if let Some(refresh_token) = token.refresh_token() {
                    session.refresh_token.clone_from(refresh_token.secret());
                }
                Ok(())
            }
            Err(RequestTokenError::ServerResponse(answer))
                if matches!(
                    answer.error(),
                    BasicErrorResponseType::InvalidGrant
                        | BasicErrorResponseType::InvalidClient
                        | BasicErrorResponseType::UnauthorizedClient
                ) =>
            {
                Err(NotRenewed::SignedOut)
            }
            Err(error) => {
                warn!("can't renew the sign-in: {error}");
                Err(NotRenewed::Trouble)
            }
        }
    }

    /// Tells the sign-in service that this session is over. If that fails, the session is still
    /// gone from this computer.
    pub async fn end(&self, session: &Session) {
        let Some(url) = session.endpoints.revocation_endpoint.clone() else {
            return;
        };
        let form = [
            ("token", &*session.refresh_token),
            ("token_type_hint", "refresh_token"),
            ("client_id", &*session.client_id),
        ];
        let request = self.shared.http.post(url).form(&form);
        // Not for long, the next person may be waiting to sign in.
        match request.timeout(Duration::from_secs(5)).send().await {
            Ok(response) if response.status().is_success() => {}
            Ok(response) => warn!("can't end the sign-in: {}", response.status()),
            Err(error) => warn!("can't end the sign-in: {error}"),
        }
    }

    async fn sign_in_service(&self) -> Result<SignIn, Problem> {
        let url = self.shared.relay.join(SIGN_IN_PATH);
        self.fetch(url.map_err(|_| Problem::Unreachable)?).await
    }

    async fn fetch<T: DeserializeOwned>(&self, url: Url) -> Result<T, Problem> {
        let response = self.shared.http.get(url).send().await;
        let response = response.map_err(|error| {
            warn!("{error}");
            Problem::Unreachable
        })?;
        match response.status().as_u16() {
            200 => response.json().await.map_err(|_| Problem::SignInFailed),
            404 => Err(Problem::NotSetUp),
            _ => Err(Problem::Unreachable),
        }
    }
}

/// Our HTTP client in the form that the OAuth library wants.
struct Http(reqwest::Client);

impl<'c> AsyncHttpClient<'c> for Http {
    type Error = reqwest::Error;
    type Future = Pin<Box<dyn Future<Output = Result<HttpResponse, Self::Error>> + Send + 'c>>;

    fn call(&'c self, request: HttpRequest) -> Self::Future {
        Box::pin(async {
            let response = self.0.execute(request.try_into()?).await?;
            let mut answer = HttpResponse::default();
            *answer.status_mut() = response.status();
            answer.headers_mut().clone_from(response.headers());
            *answer.body_mut() = response.bytes().await?.to_vec();
            Ok(answer)
        })
    }
}

fn service(client_id: &str, endpoints: &Endpoints) -> Service {
    let redirect = Url::parse(REDIRECT);
    #[expect(clippy::expect_used, reason = "it is always the same address")]
    let redirect = redirect.expect("the address is right");
    BasicClient::new(ClientId::new(client_id.to_owned()))
        .set_auth_uri(AuthUrl::from_url(endpoints.authorization_endpoint.clone()))
        .set_token_uri(TokenUrl::from_url(endpoints.token_endpoint.clone()))
        .set_redirect_uri(RedirectUrl::from_url(redirect))
}

fn end_of(token: &BasicTokenResponse) -> u64 {
    let lifetime = token.expires_in().unwrap_or(2 * MARGIN);
    seconds_since_1970().saturating_add(lifetime.as_secs())
}

fn seconds_since_1970() -> u64 {
    let now = SystemTime::now().duration_since(UNIX_EPOCH);
    now.map_or(0, |time| time.as_secs())
}

/// What the browser brings back, and where to say which page it gets.
type Return = (Answer, oneshot::Sender<Outcome>);
type Answer = HashMap<String, String>;

/// How it went, for the page in the browser.
#[derive(Clone, Copy)]
enum Outcome {
    SignedIn,
    Cancelled,
    Failed,
    Unknown,
}

/// Waits for the browser to come back.
struct Returns {
    answers: mpsc::Receiver<Return>,
    stop: Option<oneshot::Sender<()>>,
    server: tokio::task::JoinHandle<()>,
}

impl Returns {
    fn listen(listener: TcpListener) -> Self {
        let (sender, answers) = mpsc::channel(1);
        let (stop, stopped) = oneshot::channel::<()>();
        let router = Router::new()
            .route("/callback", get(callback))
            .with_state(sender);
        let server = axum::serve(listener, router).with_graceful_shutdown(async {
            let _ = stopped.await;
        });
        Self {
            answers,
            stop: Some(stop),
            server: tokio::spawn(async {
                let _ = server.await;
            }),
        }
    }

    async fn next(&mut self) -> Option<Return> {
        self.answers.recv().await
    }

    /// Lets the last page get through to the browser.
    async fn finish(mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        // Browsers open connections that they never use.
        let _ = timeout(Duration::from_secs(1), &mut self.server).await;
    }
}

impl Drop for Returns {
    fn drop(&mut self) {
        self.server.abort();
    }
}

async fn callback(
    State(sender): State<mpsc::Sender<Return>>,
    Query(answer): Query<Answer>,
) -> impl IntoResponse {
    let (reply, outcome) = oneshot::channel();
    let sent = sender.send((answer, reply)).await;
    let outcome = match sent {
        Ok(()) => outcome.await.unwrap_or(Outcome::Unknown),
        Err(_) => Outcome::Unknown,
    };
    let (title, text) = match outcome {
        Outcome::SignedIn => (
            "You’re signed in",
            "You can close this page and go back to Launchpad.",
        ),
        Outcome::Cancelled => (
            "You’re not signed in",
            "Go back to Launchpad if you want to try again.",
        ),
        Outcome::Failed => (
            "Signing in didn’t work",
            "Go back to Launchpad and try again.",
        ),
        Outcome::Unknown => (
            "This page is out of date",
            "Go back to Launchpad and sign in from there.",
        ),
    };
    let page = include_str!("callback.html")
        .replace("{title}", title)
        .replace("{text}", text);
    let headers = [
        (CACHE_CONTROL, "no-store"),
        (REFERRER_POLICY, "no-referrer"),
    ];
    (headers, Html(page))
}
