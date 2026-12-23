//! Sets up signing in for development. Clerk gives out a temporary instance without an account,
//! which is what its own tools use for a new project. This makes one, switches on what the relay
//! needs, and writes the settings where the relay finds them.

use std::{error::Error, fs::OpenOptions, io::Write, path::Path, time::Duration};

use reqwest::{Client, Method, RequestBuilder};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};

const API: &str = "https://api.clerk.com/v1";
const VERSION: &str = "2026-11-18";
const FILE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../relay/.dev.vars");

#[derive(Deserialize)]
struct Instance {
    secret_key: String,
    /// Whoever opens it can take over the instance.
    claim_url: String,
}

#[derive(Deserialize)]
struct Application {
    client_id: String,
    discovery_url: String,
}

#[derive(Deserialize)]
struct Discovery {
    issuer: String,
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn Error>> {
    if Path::new(FILE).exists() {
        println!("Signing in is set up already, in crates/relay/.dev.vars.");
        println!("To start again with a new instance and no people in it, delete that file first.");
        return Ok(());
    }
    let http = Client::builder().timeout(Duration::from_secs(20)).build()?;
    let new = http.post(format!("{API}/accountless_applications"));
    let instance: Instance = answer(new).await?;
    let ask = |method: Method, path: &str, body: Value| {
        http.request(method, format!("{API}{path}"))
            .bearer_auth(&instance.secret_key)
            .json(&body)
    };

    // Otherwise Clerk asks people to make an organization, which the relay does for them. Clerk does
    // not document the second setting, so look whether it still takes it.
    let organizations = json!({ "enabled": true, "force_organization_selection": false });
    let change = ask(
        Method::PATCH,
        "/instance/organization_settings",
        organizations,
    );
    let organizations: Value = answer(change).await?;
    if organizations.get("force_organization_selection") != Some(&Value::Bool(false)) {
        return Err("Clerk would ask people to make an organization themselves".into());
    }
    // The relay checks access tokens by itself, which works with this kind only.
    let tokens = json!({ "oauth_jwt_access_tokens": true });
    let change = ask(
        Method::PATCH,
        "/instance/oauth_application_settings",
        tokens,
    );
    answer::<Value>(change).await?;
    let app = json!({
        "name": "Launchpad",
        "redirect_uris": [client::REDIRECT],
        "scopes": "openid offline_access",
        "public": true,
        "pkce_required": true,
        "consent_screen_enabled": true,
    });
    let app: Application = answer(ask(Method::POST, "/oauth_applications", app)).await?;
    let Discovery { issuer } = answer(http.get(&app.discovery_url)).await?;

    let mut file = OpenOptions::new();
    file.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut file, 0o600);
    write!(
        file.open(FILE)?,
        "# A temporary Clerk instance, made by `cargo run -p clerk-setup`. To keep it, open this\n\
         # and sign in to Clerk. Do not share it: whoever opens it first gets the instance.\n\
         # {}\n\
         CLERK_ISSUER={issuer}\n\
         CLERK_CLIENT_ID={}\n\
         CLERK_SECRET_KEY={}\n",
        instance.claim_url,
        app.client_id,
        instance.secret_key,
    )?;
    println!("Signing in is set up, with a temporary Clerk instance: {issuer}");
    println!("Its settings and the link to keep it are in crates/relay/.dev.vars.");
    Ok(())
}

async fn answer<T: DeserializeOwned>(request: RequestBuilder) -> Result<T, Box<dyn Error>> {
    let response = request.header("Clerk-API-Version", VERSION).send().await?;
    let (status, path) = (response.status(), response.url().path().to_owned());
    if !status.is_success() {
        let reason = response.text().await.unwrap_or_default();
        return Err(format!("Clerk said no to {path}: {status} {reason}").into());
    }
    Ok(response.json().await?)
}
