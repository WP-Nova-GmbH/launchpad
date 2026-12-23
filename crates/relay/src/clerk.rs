use std::{pin::pin, time::Duration};

use futures_util::future::{Either, select};
use jsonwebtoken::{Algorithm, DecodingKey, Validation, decode, decode_header, jwk::JwkSet};
use relay_protocol::organization::{Organization, Person, SignIn};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use worker::{
    AbortController, CfProperties, Delay, Env, Error, Fetch, Headers, Method, Request, RequestInit,
    Result, console_error,
};

/// Clerk, where people sign in and where organizations and their members are kept.
#[derive(Clone)]
pub struct Clerk {
    sign_in: SignIn,
    api: String,
    secret: String,
}

/// A person and the organization they work in.
#[derive(Serialize, Deserialize)]
pub struct Member {
    pub person: Person,
    pub organization: Organization,
}

/// What an access token proves.
pub struct Proof {
    pub person: String,
    /// In seconds since 1970.
    pub until: u64,
}

const PATIENCE: Duration = Duration::from_secs(10);
/// How long Cloudflare can keep Clerk's public keys.
const KEYS_LIFETIME: i32 = 300;

impl Clerk {
    /// Nothing if the relay is not set up for signing in.
    pub fn from_env(env: &Env) -> Option<Self> {
        let var = |name| Some(env.var(name).ok()?.to_string()).filter(|value| !value.is_empty());
        Some(Self {
            sign_in: SignIn {
                issuer: var("CLERK_ISSUER")?,
                client_id: var("CLERK_CLIENT_ID")?,
            },
            api: var("CLERK_API")?,
            secret: env.secret("CLERK_SECRET_KEY").ok()?.to_string(),
        })
    }

    pub fn sign_in(&self) -> &SignIn {
        &self.sign_in
    }

    /// Checks an access token. Nothing if it is wrong, too old or meant for another program.
    pub async fn check(&self, token: &str) -> Result<Option<Proof>> {
        let Ok(header) = decode_header(token) else {
            return Ok(None);
        };
        // Clerk signs other tokens with the same key, for example for a browser session.
        if header.typ.as_deref() != Some("at+jwt") {
            return Ok(None);
        }
        let keys: JwkSet = self.keys().await?;
        let key = header.kid.as_deref().and_then(|id| keys.find(id));
        let Some(key) = key.and_then(|key| DecodingKey::from_jwk(key).ok()) else {
            return Ok(None);
        };
        let mut validation = Validation::new(Algorithm::RS256);
        validation.set_required_spec_claims(&["exp", "iss", "sub"]);
        validation.set_issuer(&[&self.sign_in.issuer]);
        // Who it is for is in `client_id`. Clerk leaves `aud` out or fills it as the app asks.
        validation.validate_aud = false;

        #[derive(Deserialize)]
        struct Claims {
            sub: String,
            client_id: String,
            exp: u64,
        }
        let claims = decode::<Claims>(token, &key, &validation).ok();
        Ok(claims
            .map(|token| token.claims)
            .filter(|claims| claims.client_id == self.sign_in.client_id && is_id(&claims.sub))
            .map(|claims| Proof {
                person: claims.sub,
                until: claims.exp,
            }))
    }

    /// The organization a person joined last. Nothing if they are in none.
    pub async fn membership(&self, person: &str) -> Result<Option<Member>> {
        #[derive(Deserialize)]
        struct Memberships {
            data: Vec<Membership>,
        }
        #[derive(Deserialize)]
        struct Membership {
            organization: Organization,
            public_user_data: Option<User>,
            created_at: u64,
        }
        let path = format!("/users/{person}/organization_memberships?limit=100");
        let memberships: Memberships = self.ask(Method::Get, &path, None).await?;
        let latest = memberships.data.into_iter();
        let latest = latest.max_by_key(|membership| membership.created_at);
        let Some(membership) = latest else {
            return Ok(None);
        };
        let user = membership.public_user_data.unwrap_or_default();
        if user.banned {
            return Err(Error::RustError("this person is banned".to_owned()));
        }
        Ok(Some(Member {
            person: user.person(person),
            organization: membership.organization,
        }))
    }

    /// Makes an organization for a person, with them as its admin.
    pub async fn create_organization(&self, person: &str) -> Result<Member> {
        #[derive(Serialize)]
        struct New<'a> {
            name: &'a str,
            created_by: &'a str,
        }
        let user = self.user(person).await?;
        let first_name = user.first_name.as_deref().unwrap_or_default().trim();
        let name = if first_name.is_empty() {
            "My organization".to_owned()
        } else {
            format!("{first_name}'s organization")
        };
        let new = serde_json::to_string(&New {
            name: &name,
            created_by: person,
        })?;
        Ok(Member {
            organization: self.ask(Method::Post, "/organizations", Some(new)).await?,
            person: user.person(person),
        })
    }

    pub async fn person(&self, id: &str) -> Result<Person> {
        Ok(self.user(id).await?.person(id))
    }

    async fn user(&self, id: &str) -> Result<User> {
        let user: User = self.ask(Method::Get, &format!("/users/{id}"), None).await?;
        if user.banned {
            return Err(Error::RustError("this person is banned".to_owned()));
        }
        Ok(user)
    }

    async fn keys(&self) -> Result<JwkSet> {
        let mut init = RequestInit::new();
        init.with_cf_properties(CfProperties {
            cache_everything: Some(true),
            cache_ttl: Some(KEYS_LIFETIME),
            ..Default::default()
        });
        let url = format!("{}/.well-known/jwks.json", self.sign_in.issuer);
        fetch("its keys", Request::new_with_init(&url, &init)?).await
    }

    /// Calls Clerk's Backend API.
    async fn ask<T: DeserializeOwned>(
        &self,
        method: Method,
        path: &str,
        body: Option<String>,
    ) -> Result<T> {
        let headers = Headers::new();
        headers.set("Authorization", &format!("Bearer {}", self.secret))?;
        headers.set("Clerk-API-Version", "2026-11-18")?;
        headers.set("Content-Type", "application/json")?;
        let mut init = RequestInit::new();
        init.with_method(method)
            .with_headers(headers)
            .with_body(body.map(Into::into));
        let url = format!("{}{path}", self.api);
        fetch("its API", Request::new_with_init(&url, &init)?).await
    }
}

#[derive(Default, Deserialize)]
struct User {
    first_name: Option<String>,
    last_name: Option<String>,
    /// An access token still works for a while after that.
    #[serde(default)]
    banned: bool,
}

impl User {
    fn person(self, id: &str) -> Person {
        let names = [self.first_name, self.last_name];
        let names: Vec<_> = names.into_iter().flatten().collect();
        Person {
            id: id.to_owned(),
            name: names.join(" ").trim().to_owned(),
        }
    }
}

/// IDs become part of paths and tags, so nothing else may look like one.
fn is_id(text: &str) -> bool {
    (1..=64).contains(&text.len())
        && text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte))
}

async fn fetch<T: DeserializeOwned>(what: &str, request: Request) -> Result<T> {
    let controller = AbortController::default();
    let signal = controller.signal();
    let answer = async {
        let mut response = Fetch::Request(request).send_with_signal(&signal).await?;
        let status = response.status_code();
        if status == 200 {
            return response.json().await;
        }
        // Clerk says here what is wrong with our settings, and nothing about the person.
        let body = response.text().await.unwrap_or_default();
        let body: String = body.chars().take(500).collect();
        Err(Error::RustError(format!("{status} {body}")))
    };
    let result = match select(pin!(answer), pin!(Delay::from(PATIENCE))).await {
        Either::Left((result, _)) => result,
        Either::Right(_) => {
            controller.abort();
            Err(Error::RustError("no answer in time".to_owned()))
        }
    };
    if let Err(error) = &result {
        console_error!("Clerk, {what}: {error}");
    }
    result
}
