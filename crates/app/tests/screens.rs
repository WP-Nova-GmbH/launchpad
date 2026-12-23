//! Draws every screen without a window. The pages are in `target/tmp/screens`, to look at them in
//! a browser.

#![allow(
    clippy::expect_used,
    reason = "a test that panics has failed, and that is all"
)]

use std::fs;

use app::{Screens, head};
use client::{Organization, Person, Problem, Stage, View, Workspace};
use dioxus::prelude::*;
use serde_json::{Value, json};

fn workspace(settings: Value) -> Workspace {
    Workspace {
        organization: Organization {
            id: "org_1".to_owned(),
            name: "Ada's organization".to_owned(),
        },
        person: Person {
            id: "user_1".to_owned(),
            name: "Ada Lovelace".to_owned(),
        },
        settings: serde_json::from_value(settings).expect("the settings are right"),
        unsynced: 0,
        connected: true,
    }
}

#[component]
fn Drawing(view: View) -> Element {
    rsx! {
        Screens { view, on_action: move |_| {} }
    }
}

fn draw(name: &str, stage: Stage, problem: Option<Problem>) -> String {
    let view = View { stage, problem };
    let mut dom = VirtualDom::new_with_props(Drawing, DrawingProps { view });
    dom.rebuild_in_place();
    let page = dioxus_ssr::render(&dom);
    let directory = concat!(env!("CARGO_TARGET_TMPDIR"), "/screens");
    fs::create_dir_all(directory).expect("there is room");
    let html = format!(
        "<!doctype html><meta charset=\"utf-8\">{}<div id=\"main\">{page}</div>",
        head()
    );
    fs::write(format!("{directory}/{name}.html"), html).expect("there is room");
    page
}

#[test]
fn someone_new_is_asked_to_sign_in() {
    let page = draw("signed-out", Stage::SignedOut, None);
    assert!(page.contains("Sign in with your browser"));
    assert!(!page.contains("role=\"alert\""));

    let page = draw("problem", Stage::SignedOut, Some(Problem::Unreachable));
    assert!(page.contains("role=\"alert\""));
    assert!(page.contains("Check your internet connection"));
}

#[test]
fn it_says_what_it_is_waiting_for() {
    assert!(draw("signing-in", Stage::SigningIn, None).contains("Go on in your browser"));
    assert!(draw("opening", Stage::Opening, None).contains("Opening your organization"));
}

#[test]
fn an_empty_organization_asks_for_a_project() {
    let page = draw("empty", Stage::Open(workspace(json!({}))), None);
    assert!(page.contains("Add your first project"));
    // Whatever it is set to, nothing could be clicked.
    assert!(!page.contains("inert"));
    assert!(page.contains("Ada&#39;s organization") || page.contains("Ada's organization"));
    assert!(page.contains("Ada Lovelace"));
}

#[test]
fn projects_are_listed_and_the_first_is_open() {
    let settings = json!({
        "organization/name": "Nova <b>",
        "projects/b": { "name": "Website", "color": "violet" },
        "projects/a": { "name": "Portal", "color": "teal", "repository": "github.com/acme/portal" },
    });
    let mut open = workspace(settings.clone());
    let page = draw("project", Stage::Open(open.clone()), None);
    assert!(page.contains("github.com/acme/portal"));
    assert!(page.find("Portal") < page.find("Website"));
    assert!(!page.contains("<b>"));
    assert!(!page.contains("Not connected"));
    assert!(page.contains("look-light"));

    open.connected = false;
    open.unsynced = 2;
    let page = draw("not-connected", Stage::Open(open.clone()), None);
    assert!(page.contains("2 changes will sync later"));

    let mut settings = settings;
    let dark = json!("dark");
    if let Some(settings) = settings.as_object_mut() {
        settings.insert("people/user_1/appearance".to_owned(), dark);
    }
    let page = draw("dark", Stage::Open(workspace(settings)), None);
    assert!(page.contains("look-dark"));
}
