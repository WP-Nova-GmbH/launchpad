#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{env, error::Error};

use app::{Action, Screens, head};
use client::{Appearance, Client, Keychain, Options, Stage, system_browser};
use dioxus::{
    desktop::{Config, LogicalSize, WindowBuilder, tao::window::Theme, use_window},
    prelude::*,
};
use directories::ProjectDirs;
use tracing_subscriber::EnvFilter;
use url::Url;

/// The relay to use, unless `LAUNCHPAD_RELAY` says otherwise when the app starts. Release builds
/// get the address of ours in the same variable when they are built.
const RELAY: &str = match option_env!("LAUNCHPAD_RELAY") {
    Some(address) => address,
    None => "http://localhost:8787",
};

/// What the window shows: Launchpad, or why it can't start.
#[derive(Clone)]
struct Start(Result<Client, String>);

fn main() -> Result<(), Box<dyn Error>> {
    let filter =
        EnvFilter::try_from_default_env().or_else(|_| EnvFilter::try_new("client=info"))?;
    tracing_subscriber::fmt().with_env_filter(filter).init();

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    let _on_runtime = runtime.enter();
    let start = Start(open().map_err(|error| error.to_string()));
    let window = WindowBuilder::new()
        .with_title("Launchpad")
        .with_inner_size(LogicalSize::new(1180.0, 780.0))
        .with_min_inner_size(LogicalSize::new(720.0, 480.0));
    LaunchBuilder::desktop()
        .with_cfg(Config::new().with_window(window).with_custom_head(head()))
        .with_context(start)
        .launch(Window);
    Ok(())
}

fn open() -> Result<Client, Box<dyn Error>> {
    let address = env::var("LAUNCHPAD_RELAY").unwrap_or_else(|_| RELAY.to_owned());
    let relay: Url = address.parse()?;
    // Each relay has its own organizations and its own sign-in.
    let name: String = relay
        .authority()
        .chars()
        .map(|letter| if letter == ':' { '-' } else { letter })
        .collect();
    let directories = ProjectDirs::from("ai", "WP Nova", "Launchpad");
    let directories = directories.ok_or("this computer has no home directory")?;
    Ok(Client::open(Options {
        relay,
        directory: directories.data_local_dir().join(&name),
        vault: Box::new(Keychain { name }),
        browser: system_browser(),
    })?)
}

#[component]
fn Window() -> Element {
    match use_context::<Start>().0 {
        Ok(client) => {
            use_context_provider(|| client);
            rsx! {
                Launchpad {}
            }
        }
        Err(problem) => rsx! {
            div { class: "app",
                main { class: "welcome",
                    div { class: "words",
                        h1 { "Launchpad can’t start" }
                        p { class: "lead", "{problem}" }
                    }
                }
            }
        },
    }
}

#[component]
fn Launchpad() -> Element {
    let client = use_context::<Client>();
    let window = use_window();
    let mut view = use_signal(|| client.view().borrow().clone());
    use_future({
        let client = client.clone();
        move || {
            let mut news = client.view();
            let window = window.clone();
            async move {
                loop {
                    let new = news.borrow_and_update().clone();
                    // The person was in their browser until now.
                    if view.peek().stage == Stage::SigningIn && new.stage != Stage::SigningIn {
                        window.set_focus();
                    }
                    window.set_theme(match &new.stage {
                        Stage::Open(workspace) => match workspace.appearance() {
                            Appearance::Light => Some(Theme::Light),
                            Appearance::Dark => Some(Theme::Dark),
                            Appearance::System => None,
                        },
                        _ => Some(Theme::Light),
                    });
                    if *view.peek() != new {
                        view.set(new);
                    }
                    if news.changed().await.is_err() {
                        break;
                    }
                }
            }
        }
    });
    let act = move |action| match action {
        Action::SignIn => client.sign_in(),
        Action::CancelSignIn => client.cancel_sign_in(),
        Action::SignOut => client.sign_out(),
        Action::RenameOrganization(name) => client.rename_organization(&name),
        Action::SaveProject(project) => client.save_project(&project),
        Action::RemoveProject(id) => client.remove_project(&id),
        Action::ChooseAppearance(appearance) => {
            if let Stage::Open(workspace) = &view.peek().stage {
                client.choose_appearance(&workspace.person, appearance);
            }
        }
    };
    rsx! {
        Screens { view: view(), on_action: act }
    }
}
