use std::{
    collections::HashMap,
    net::TcpListener,
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use axum::{
    Form, Json, Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Redirect, Response},
    routing::{get, post},
};
use data_encoding::BASE64URL_NOPAD;
use jsonwebtoken::{
    Algorithm, EncodingKey, Header, encode,
    jwk::{Jwk, JwkSet},
};
use rsa::{PrivateKey, pkcs1::EncodeRsaPrivateKey};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use url::Url;

const CLIENT_ID: &str = "launchpad-app";
const SECRET_KEY: &str = "sk_test_stand_in";
/// The only address that Clerk may send people back to, as in its dashboard.
const REDIRECT: &str = "http://127.0.0.1:34340/callback";
const KEY_ID: &str = "ins_stand_in";

/// A stand-in for Clerk. It answers in the same form as Clerk's Backend API and its OAuth
/// endpoints, as far as the relay and the apps use them, and refuses what Clerk refuses.
pub struct Clerk {
    pub issuer: String,
    inner: Arc<Inner>,
}

struct Inner {
    issuer: String,
    key: EncodingKey,
    records: Mutex<Records>,
}

#[derive(Default)]
struct Records {
    /// By ID.
    people: HashMap<String, Person>,
    organizations: Vec<Organization>,
    codes: HashMap<String, Code>,
    /// Refresh tokens and whether they are still good.
    refresh_tokens: HashMap<String, (Grant, bool)>,
    revoked: Vec<u32>,
    last_id: u32,
    /// New organizations are not listed as long as this is on.
    slow: bool,
    down: bool,
}

struct Person {
    first_name: Option<String>,
    last_name: Option<String>,
    banned: bool,
}

struct Organization {
    id: String,
    name: String,
    listed: bool,
    /// The members and when each joined.
    members: Vec<(String, u64)>,
}

#[derive(Clone)]
struct Grant {
    id: u32,
    person: String,
}

struct Code {
    grant: Grant,
    challenge: String,
    redirect: String,
}

/// What is in an access token.
#[derive(Serialize)]
pub struct Claims {
    pub iss: String,
    pub sub: String,
    pub client_id: String,
    pub exp: u64,
    pub iat: u64,
    pub scope: String,
    pub jti: String,
}

impl Clerk {
    pub fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("there is a free port");
        let address = listener.local_addr().expect("the port is known");
        let issuer = format!("http://{address}");
        let mut random = rsa::rand_core::UnwrapErr(getrandom::SysRng);
        let key = PrivateKey::new(&mut random, 2048).expect("a key is found");
        let key = key.to_pkcs1_der().expect("the key can be written");
        let inner = Arc::new(Inner {
            issuer: issuer.clone(),
            key: EncodingKey::from_rsa_der(key.as_bytes()),
            records: Mutex::default(),
        });
        let router = Router::new()
            .route("/.well-known/jwks.json", get(keys))
            .route("/.well-known/oauth-authorization-server", get(metadata))
            .route("/oauth/authorize", get(authorize))
            .route("/oauth/token", post(token))
            .route("/oauth/token/revoke", post(revoke))
            .route("/v1/users/{id}", get(user))
            .route("/v1/users/{id}/organization_memberships", get(memberships))
            .route("/v1/organizations", post(create_organization))
            .with_state(Arc::clone(&inner));
        listener.set_nonblocking(true).expect("the port is ours");
        thread::spawn(|| {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("there is a runtime")
                .block_on(async {
                    let listener = tokio::net::TcpListener::from_std(listener)?;
                    axum::serve(listener, router).await
                })
        });
        Self { issuer, inner }
    }

    /// The relay's settings for using this Clerk.
    pub fn vars(&self) -> Vec<(&'static str, String)> {
        vec![
            ("CLERK_ISSUER", self.issuer.clone()),
            ("CLERK_CLIENT_ID", CLIENT_ID.to_owned()),
            ("CLERK_API", format!("{}/v1", self.issuer)),
            ("CLERK_SECRET_KEY", SECRET_KEY.to_owned()),
        ]
    }

    fn records(&self) -> MutexGuard<'_, Records> {
        self.inner.records()
    }

    /// Adds someone with an account and returns their ID.
    pub fn add_person(&self, first_name: Option<&str>, last_name: Option<&str>) -> String {
        let mut records = self.records();
        let id = format!("user_{}", records.next_id());
        let person = Person {
            first_name: first_name.map(str::to_owned),
            last_name: last_name.map(str::to_owned),
            banned: false,
        };
        records.people.insert(id.clone(), person);
        id
    }

    pub fn ban(&self, person: &str) {
        if let Some(person) = self.records().people.get_mut(person) {
            person.banned = true;
        }
    }

    /// Adds an organization and returns its ID.
    pub fn add_organization(&self, name: &str) -> String {
        self.records().add_organization(name)
    }

    /// Makes someone a member of an organization.
    pub fn join(&self, person: &str, organization: &str) {
        let mut records = self.records();
        let joined = records.next_id().into();
        let mut organizations = records.organizations.iter_mut();
        let organization = organizations.find(|other| other.id == organization);
        let organization = organization.expect("the organization exists");
        organization.members.push((person.to_owned(), joined));
    }

    pub fn leave(&self, person: &str, organization: &str) {
        for other in &mut self.records().organizations {
            if other.id == organization {
                other.members.retain(|(member, _)| member != person);
            }
        }
    }

    /// The names of the organizations that someone is in.
    pub fn organizations_of(&self, person: &str) -> Vec<String> {
        let records = self.records();
        let organizations = records.organizations.iter();
        organizations
            .filter(|organization| organization.members.iter().any(|(id, _)| id == person))
            .map(|organization| organization.name.clone())
            .collect()
    }

    /// Whether new organizations take a while to show up in the list of memberships.
    pub fn be_slow(&self, slow: bool) {
        self.records().slow = slow;
    }

    /// Whether every request fails.
    pub fn be_down(&self, down: bool) {
        self.records().down = down;
    }

    /// Ends everything that someone is signed in to. Their access tokens still work for a while.
    pub fn sign_out_everywhere(&self, person: &str) {
        for (grant, good) in self.records().refresh_tokens.values_mut() {
            if grant.person == person {
                *good = false;
            }
        }
    }

    /// How many of someone's sign-ins can still be renewed.
    pub fn sign_ins_of(&self, person: &str) -> usize {
        let records = self.records();
        let tokens = records.refresh_tokens.values();
        tokens
            .filter(|(grant, good)| *good && grant.person == person)
            .count()
    }

    /// An access token as someone gets it by signing in.
    pub fn token(&self, person: &str) -> String {
        self.token_with(person, |_, _| {})
    }

    /// The same with something changed about it.
    pub fn token_with(
        &self,
        person: &str,
        change: impl FnOnce(&mut Header, &mut Claims),
    ) -> String {
        self.inner.access_token(person, change)
    }
}

impl Inner {
    fn records(&self) -> MutexGuard<'_, Records> {
        self.records.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn access_token(&self, person: &str, change: impl FnOnce(&mut Header, &mut Claims)) -> String {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("it is after 1970");
        let mut header = Header::new(Algorithm::RS256);
        header.typ = Some("at+jwt".to_owned());
        header.kid = Some(KEY_ID.to_owned());
        let mut claims = Claims {
            iss: self.issuer.clone(),
            sub: person.to_owned(),
            client_id: CLIENT_ID.to_owned(),
            exp: (now + Duration::from_secs(24 * 60 * 60)).as_secs(),
            iat: now.as_secs(),
            scope: "openid offline_access".to_owned(),
            jti: random(),
        };
        change(&mut header, &mut claims);
        encode(&header, &claims, &self.key).expect("the token can be signed")
    }
}

impl Records {
    fn next_id(&mut self) -> u32 {
        self.last_id += 1;
        self.last_id
    }

    fn add_organization(&mut self, name: &str) -> String {
        let id = format!("org_{}", self.next_id());
        self.organizations.push(Organization {
            id: id.clone(),
            name: name.to_owned(),
            listed: !self.slow,
            members: Vec::new(),
        });
        id
    }

    /// Turns away whoever is not the relay.
    fn check(&self, headers: &HeaderMap) -> Result<(), Refusal> {
        if self.down {
            return Err(refuse(StatusCode::SERVICE_UNAVAILABLE, "down"));
        }
        let authorization = headers.get("Authorization");
        let expected = format!("Bearer {SECRET_KEY}");
        if authorization.is_none_or(|value| value.as_bytes() != expected.as_bytes()) {
            return Err(refuse(StatusCode::UNAUTHORIZED, "authentication_invalid"));
        }
        Ok(())
    }

    /// A refresh token works once. Using it again ends the whole sign-in, as with Clerk.
    fn renew(&mut self, token: &str) -> Option<Grant> {
        let (grant, good) = self.refresh_tokens.get_mut(token)?;
        let grant = grant.clone();
        if std::mem::take(good) && !self.revoked.contains(&grant.id) {
            return Some(grant);
        }
        self.end(&grant);
        None
    }

    fn end(&mut self, grant: &Grant) {
        self.revoked.push(grant.id);
        for (other, good) in self.refresh_tokens.values_mut() {
            *good &= other.id != grant.id;
        }
    }
}

type Refusal = (StatusCode, Json<Value>);

fn refuse(status: StatusCode, code: &str) -> Refusal {
    (status, Json(json!({ "errors": [{ "code": code }] })))
}

/// The form OAuth has for this.
fn refuse_oauth(error: &str) -> Refusal {
    (StatusCode::BAD_REQUEST, Json(json!({ "error": error })))
}

fn random() -> String {
    let mut bytes = [0; 24];
    getrandom::fill(&mut bytes).expect("there is randomness");
    BASE64URL_NOPAD.encode(&bytes)
}

async fn keys(State(clerk): State<Arc<Inner>>) -> Json<JwkSet> {
    let mut key =
        Jwk::from_encoding_key(&clerk.key, Algorithm::RS256).expect("the key can be shown");
    key.common.key_id = Some(KEY_ID.to_owned());
    Json(JwkSet { keys: vec![key] })
}

async fn metadata(State(clerk): State<Arc<Inner>>) -> Json<Value> {
    let issuer = &clerk.issuer;
    Json(json!({
        "issuer": issuer,
        "authorization_endpoint": format!("{issuer}/oauth/authorize"),
        "token_endpoint": format!("{issuer}/oauth/token"),
        "revocation_endpoint": format!("{issuer}/oauth/token/revoke"),
        "authorization_response_iss_parameter_supported": true,
        "code_challenge_methods_supported": ["S256"],
    }))
}

#[derive(Deserialize)]
struct Authorize {
    client_id: String,
    response_type: String,
    redirect_uri: String,
    state: String,
    code_challenge: String,
    code_challenge_method: String,
}

/// Clerk shows its pages here. In a test, the header `Person` says who signed in, and without it
/// they clicked "Cancel".
async fn authorize(
    State(clerk): State<Arc<Inner>>,
    Query(ask): Query<Authorize>,
    headers: HeaderMap,
) -> Response {
    if ask.client_id != CLIENT_ID
        || ask.redirect_uri != REDIRECT
        || ask.response_type != "code"
        || ask.code_challenge_method != "S256"
    {
        return refuse_oauth("invalid_request").into_response();
    }
    let mut back = Url::parse(REDIRECT).expect("the address is right");
    back.query_pairs_mut()
        .append_pair("state", &ask.state)
        .append_pair("iss", &clerk.issuer);
    match headers
        .get("Person")
        .and_then(|person| person.to_str().ok())
    {
        Some(person) => {
            let mut records = clerk.records();
            let code = random();
            let grant = Grant {
                id: records.next_id(),
                person: person.to_owned(),
            };
            records.codes.insert(
                code.clone(),
                Code {
                    grant,
                    challenge: ask.code_challenge,
                    redirect: ask.redirect_uri,
                },
            );
            back.query_pairs_mut().append_pair("code", &code);
        }
        None => {
            back.query_pairs_mut().append_pair("error", "access_denied");
        }
    }
    Redirect::to(back.as_str()).into_response()
}

#[derive(Deserialize)]
#[serde(tag = "grant_type", rename_all = "snake_case")]
enum Token {
    AuthorizationCode {
        client_id: String,
        code: String,
        redirect_uri: String,
        code_verifier: String,
    },
    RefreshToken {
        client_id: String,
        refresh_token: String,
    },
}

async fn token(
    State(clerk): State<Arc<Inner>>,
    Form(ask): Form<Token>,
) -> Result<Json<Value>, Refusal> {
    let mut records = clerk.records();
    if records.down {
        return Err(refuse(StatusCode::SERVICE_UNAVAILABLE, "down"));
    }
    let (client, grant) = match ask {
        Token::AuthorizationCode {
            client_id,
            code,
            redirect_uri,
            code_verifier,
        } => {
            let challenge = BASE64URL_NOPAD.encode(&Sha256::digest(code_verifier));
            let code = records.codes.remove(&code);
            let code =
                code.filter(|code| code.challenge == challenge && code.redirect == redirect_uri);
            (client_id, code.map(|code| code.grant))
        }
        Token::RefreshToken {
            client_id,
            refresh_token,
        } => (client_id, records.renew(&refresh_token)),
    };
    if client != CLIENT_ID {
        return Err(refuse_oauth("invalid_client"));
    }
    let grant = grant.ok_or_else(|| refuse_oauth("invalid_grant"))?;
    let access_token = clerk.access_token(&grant.person, |_, _| {});
    let refresh_token = random();
    records
        .refresh_tokens
        .insert(refresh_token.clone(), (grant, true));
    Ok(Json(json!({
        "access_token": access_token,
        "refresh_token": refresh_token,
        "token_type": "Bearer",
        "expires_in": 24 * 60 * 60,
        "scope": "openid offline_access",
    })))
}

#[derive(Deserialize)]
struct Revoke {
    token: String,
}

async fn revoke(State(clerk): State<Arc<Inner>>, Form(Revoke { token }): Form<Revoke>) {
    let mut records = clerk.records();
    if let Some((grant, _)) = records.refresh_tokens.get(&token).cloned() {
        records.end(&grant);
    }
}

async fn user(
    State(clerk): State<Arc<Inner>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Value>, Refusal> {
    let records = clerk.records();
    records.check(&headers)?;
    let person = records.people.get(&id);
    let person = person.ok_or_else(|| refuse(StatusCode::NOT_FOUND, "resource_not_found"))?;
    Ok(Json(json!({
        "id": id,
        "object": "user",
        "first_name": person.first_name,
        "last_name": person.last_name,
        "banned": person.banned,
    })))
}

async fn memberships(
    State(clerk): State<Arc<Inner>>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Json<Value>, Refusal> {
    let records = clerk.records();
    records.check(&headers)?;
    let person = records.people.get(&id);
    let person = person.ok_or_else(|| refuse(StatusCode::NOT_FOUND, "resource_not_found"))?;
    let mut data = Vec::new();
    for organization in records.organizations.iter().filter(|other| other.listed) {
        let mut members = organization.members.iter();
        if let Some((_, joined)) = members.find(|(member, _)| *member == id) {
            data.push(json!({
                "id": format!("orgmem_{joined}"),
                "object": "organization_membership",
                "role": "org:admin",
                "permissions": [],
                "public_metadata": {},
                "organization": show(organization),
                "public_user_data": {
                    "user_id": id,
                    "first_name": person.first_name,
                    "last_name": person.last_name,
                    "banned": person.banned,
                },
                "created_at": joined,
                "updated_at": joined,
            }));
        }
    }
    let total = data.len();
    Ok(Json(json!({ "data": data, "total_count": total })))
}

#[derive(Deserialize)]
struct NewOrganization {
    name: String,
    created_by: String,
}

async fn create_organization(
    State(clerk): State<Arc<Inner>>,
    headers: HeaderMap,
    Json(new): Json<NewOrganization>,
) -> Result<Json<Value>, Refusal> {
    // Long enough for two requests to overlap.
    tokio::time::sleep(Duration::from_millis(100)).await;
    let mut records = clerk.records();
    records.check(&headers)?;
    if new.name.is_empty() || new.name.len() > 256 || !records.people.contains_key(&new.created_by)
    {
        return Err(refuse(
            StatusCode::UNPROCESSABLE_ENTITY,
            "form_param_invalid",
        ));
    }
    records.add_organization(&new.name);
    let joined = records.next_id().into();
    let organization = records.organizations.last_mut();
    let organization = organization.expect("we just added it");
    organization.members.push((new.created_by, joined));
    Ok(Json(show(organization)))
}

fn show(organization: &Organization) -> Value {
    json!({
        "id": organization.id,
        "object": "organization",
        "name": organization.name,
        "slug": null,
        "max_allowed_memberships": 5,
        "public_metadata": {},
    })
}
