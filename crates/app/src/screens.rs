use client::{Appearance, Color, Problem, Project, Stage, View, Workspace, short_address};
use dioxus::prelude::*;

/// What a person does. What it leads to comes back as a new [`View`].
#[derive(Clone, Debug, PartialEq)]
pub enum Action {
    SignIn,
    CancelSignIn,
    SignOut,
    RenameOrganization(String),
    SaveProject(Project),
    RemoveProject(String),
    ChooseAppearance(Appearance),
}

#[component]
pub fn Screens(view: View, on_action: EventHandler<Action>) -> Element {
    let look = match &view.stage {
        Stage::Open(workspace) => look(workspace.appearance()),
        // As long as nobody is there to choose.
        _ => look(Appearance::Light),
    };
    let problem = view.problem;
    rsx! {
        div { class: "app {look}",
            match view.stage {
                Stage::SignedOut => rsx! {
                    Welcome {
                        title: "Sign in to Launchpad",
                        text: "Your browser opens for that. You can make an account there, too.",
                        problem,
                        button {
                            class: "button primary",
                            onclick: move |_| on_action.call(Action::SignIn),
                            "Sign in with your browser"
                        }
                    }
                },
                Stage::SigningIn => rsx! {
                    Welcome {
                        title: "Go on in your browser",
                        text: "Launchpad opens as soon as you’re signed in.",
                        problem,
                        button {
                            class: "button secondary",
                            onclick: move |_| on_action.call(Action::CancelSignIn),
                            "Cancel"
                        }
                    }
                },
                Stage::Opening => rsx! {
                    Welcome {
                        title: "Opening your organization",
                        text: "This takes a moment the first time.",
                        problem,
                        p { class: "late",
                            "It’s taking longer than usual. Check your internet connection."
                        }
                        button {
                            class: "button plain late",
                            onclick: move |_| on_action.call(Action::SignOut),
                            "Sign out"
                        }
                    }
                },
                Stage::Open(workspace) => rsx! {
                    Open { workspace, problem, on_action }
                },
            }
        }
    }
}

fn look(appearance: Appearance) -> &'static str {
    match appearance {
        Appearance::Light => "look-light",
        Appearance::Dark => "look-dark",
        Appearance::System => "look-system",
    }
}

/// The duck, in the colour that fits the background.
#[component]
fn Mark(dark: bool) -> Element {
    let svg = if dark {
        include_str!("../../../logo/mark-dark.svg")
    } else {
        include_str!("../../../logo/mark.svg")
    };
    rsx! {
        span { "aria-hidden": "true", display: "contents", dangerous_inner_html: svg }
    }
}

/// The logo stands in the page twice, because only the page knows the colours of the system.
#[component]
fn Logo(appearance: Appearance) -> Element {
    match appearance {
        Appearance::Light => rsx! {
            Mark { dark: false }
        },
        Appearance::Dark => rsx! {
            Mark { dark: true }
        },
        Appearance::System => rsx! {
            span { class: "on-light", Mark { dark: false } }
            span { class: "on-dark", Mark { dark: true } }
        },
    }
}

#[component]
fn Welcome(title: String, text: String, problem: Option<Problem>, children: Element) -> Element {
    rsx! {
        main { class: "welcome",
            div {
                Mark { dark: false }
                div { class: "words",
                    h1 { "{title}" }
                    p { class: "lead", "{text}" }
                }
                Trouble { problem }
                {children}
            }
        }
    }
}

/// Says what went wrong, if anything did.
#[component]
fn Trouble(problem: Option<Problem>) -> Element {
    rsx! {
        if let Some(problem) = problem {
            p { class: "problem", role: "alert", "{problem}" }
        }
    }
}

/// What is open in the content area.
#[derive(Clone, PartialEq)]
enum Page {
    Project(String),
    Settings,
}

#[component]
fn Open(
    workspace: Workspace,
    problem: Option<Problem>,
    on_action: EventHandler<Action>,
) -> Element {
    let mut page = use_signal(|| None::<Page>);
    let mut is_adding = use_signal(|| false);
    let projects = workspace.projects();
    let is_settings = page() == Some(Page::Settings);
    // The first one until someone picks another, also after theirs has been removed.
    let project = match page() {
        Some(Page::Settings) => None,
        Some(Page::Project(id)) => projects.iter().find(|project| project.id == id),
        None => None,
    };
    let project = project
        .or(projects.first())
        .filter(|_| !is_settings)
        .cloned();
    let current = project.as_ref().map(|project| project.id.clone());
    let person = match workspace.person.name.as_str() {
        "" => "You",
        name => name,
    };
    let initial: String = person
        .chars()
        .take(1)
        .flat_map(char::to_uppercase)
        .collect();
    let waiting = match workspace.unsynced {
        0 => "Not connected".to_owned(),
        1 => "Not connected. 1 change will sync later.".to_owned(),
        many => format!("Not connected. {many} changes will sync later."),
    };
    // Even `inert="false"` would keep the person from clicking on anything.
    let behind = is_adding().then_some(true);
    let next_color = Color::ALL
        .into_iter()
        .find(|color| projects.iter().all(|project| project.color != *color));

    rsx! {
        nav { class: "sidebar", inert: behind,
            div { class: "brand",
                Logo { appearance: workspace.appearance() }
                "Launchpad"
            }
            div { class: "section",
                span { class: "small", "Projects" }
                button {
                    class: "icon",
                    "aria-label": "New project",
                    title: "New project",
                    onclick: move |_| is_adding.set(true),
                    svg {
                        width: "16",
                        height: "16",
                        view_box: "0 0 16 16",
                        fill: "none",
                        stroke: "currentColor",
                        stroke_width: "1.6",
                        stroke_linecap: "round",
                        path { d: "M8 3v10M3 8h10" }
                    }
                }
            }
            div { class: "projects",
                for project in projects.clone() {
                    button {
                        key: "{project.id}",
                        class: "item",
                        "aria-current": if current.as_ref() == Some(&project.id) { "page" },
                        onclick: move |_| page.set(Some(Page::Project(project.id.clone()))),
                        span { class: "square {color_name(project.color)}" }
                        span { "{project.name}" }
                    }
                }
            }
            if !workspace.connected {
                p { class: "small status late", role: "status", "{waiting}" }
            }
            button {
                class: "item person",
                "aria-current": if is_settings { "page" },
                onclick: move |_| page.set(Some(Page::Settings)),
                span { class: "avatar", "aria-hidden": "true", "{initial}" }
                span { class: "lines",
                    span { "{person}" }
                    span { class: "small", "{workspace.name()}" }
                }
            }
        }
        main { class: "content", inert: behind,
            if is_settings {
                SettingsPage { workspace: workspace.clone(), problem, on_action }
            } else if let Some(project) = project {
                ProjectPage { key: "{project.id}", project, problem, on_action }
            } else {
                div { class: "column start",
                    div { class: "words",
                        h1 { "Add your first project" }
                        p { class: "lead", "A project is an app that you build with Launchpad." }
                    }
                    Trouble { problem }
                    button {
                        class: "button primary",
                        onclick: move |_| is_adding.set(true),
                        "New project"
                    }
                }
            }
        }
        if is_adding() {
            NewProject {
                color: next_color.unwrap_or_default(),
                on_close: move |()| is_adding.set(false),
                on_add: move |project: Project| {
                    page.set(Some(Page::Project(project.id.clone())));
                    is_adding.set(false);
                    on_action.call(Action::SaveProject(project));
                },
            }
        }
    }
}

#[component]
fn ProjectPage(
    project: Project,
    problem: Option<Problem>,
    on_action: EventHandler<Action>,
) -> Element {
    let mut is_removing = use_signal(|| false);
    let save = move |project| on_action.call(Action::SaveProject(project));
    let Project {
        id,
        name,
        color,
        repository,
        ..
    } = project.clone();
    rsx! {
        div { class: "column",
            div { class: "title",
                span { class: "square large {color_name(color)}" }
                h1 { "{name}" }
            }
            Trouble { problem }
            div { class: "fields",
                TextField {
                    label: "Name",
                    value: name.clone(),
                    on_save: {
                        let project = project.clone();
                        move |name: String| {
                            if !name.is_empty() {
                                save(Project { name, ..project.clone() });
                            }
                        }
                    },
                }
                TextField {
                    label: "Repository",
                    value: repository,
                    placeholder: "github.com/acme/portal",
                    on_save: {
                        let project = project.clone();
                        move |repository: String| {
                            let repository = short_address(&repository);
                            save(Project { repository, ..project.clone() });
                        }
                    },
                }
                ColorField {
                    value: color,
                    on_pick: move |color| save(Project { color, ..project.clone() }),
                }
            }
            div { class: "end",
                if is_removing() {
                    p { "This removes {name} for everyone in your organization. Its code stays where it is." }
                    div { class: "row",
                        button {
                            class: "button primary",
                            onclick: move |_| on_action.call(Action::RemoveProject(id.clone())),
                            "Remove {name}"
                        }
                        button {
                            class: "button plain",
                            onclick: move |_| is_removing.set(false),
                            "Keep it"
                        }
                    }
                } else {
                    button {
                        class: "button plain",
                        onclick: move |_| is_removing.set(true),
                        "Remove project"
                    }
                }
            }
        }
    }
}

#[component]
fn SettingsPage(
    workspace: Workspace,
    problem: Option<Problem>,
    on_action: EventHandler<Action>,
) -> Element {
    let mut is_leaving = use_signal(|| false);
    let unsynced = workspace.unsynced;
    let loss = match unsynced {
        1 => "1 change isn’t synced yet. It’s lost if you sign out now.".to_owned(),
        many => format!("{many} changes aren’t synced yet. They’re lost if you sign out now."),
    };
    let chosen = workspace.appearance();
    let looks = [
        ("Light", Appearance::Light),
        ("Dark", Appearance::Dark),
        ("Like your computer", Appearance::System),
    ];
    rsx! {
        div { class: "column",
            div { class: "words",
                h1 { "{workspace.name()}" }
                p { class: "lead", "What you change here is on all your devices right away." }
            }
            Trouble { problem }
            div { class: "fields",
                TextField {
                    label: "Name of your organization",
                    value: workspace.name(),
                    on_save: move |name| on_action.call(Action::RenameOrganization(name)),
                }
                fieldset { class: "field",
                    legend { "Appearance, only for you" }
                    div { class: "segments",
                        for (name , look) in looks {
                            button {
                                "aria-pressed": "{look == chosen}",
                                onclick: move |_| on_action.call(Action::ChooseAppearance(look)),
                                "{name}"
                            }
                        }
                    }
                }
            }
            div { class: "end",
                if is_leaving() && unsynced > 0 {
                    p { "{loss}" }
                    div { class: "row",
                        button {
                            class: "button primary",
                            onclick: move |_| on_action.call(Action::SignOut),
                            "Sign out anyway"
                        }
                        button {
                            class: "button plain",
                            onclick: move |_| is_leaving.set(false),
                            "Stay signed in"
                        }
                    }
                } else {
                    button {
                        class: "button plain",
                        onclick: move |_| {
                            if unsynced > 0 {
                                is_leaving.set(true);
                            } else {
                                on_action.call(Action::SignOut);
                            }
                        },
                        "Sign out"
                    }
                }
            }
        }
    }
}

#[component]
fn NewProject(color: Color, on_close: EventHandler<()>, on_add: EventHandler<Project>) -> Element {
    let mut name = use_signal(String::new);
    let mut repository = use_signal(String::new);
    let mut color = use_signal(|| color);
    let is_nameless = name().trim().is_empty();
    rsx! {
        div { class: "veil",
            form {
                class: "dialog",
                role: "dialog",
                "aria-modal": "true",
                "aria-labelledby": "new-project",
                onkeydown: move |event| {
                    if event.key() == Key::Escape {
                        on_close.call(());
                    }
                },
                onsubmit: move |event| {
                    event.prevent_default();
                    if !name().trim().is_empty() {
                        on_add.call(Project::new(name().trim().to_owned(), color(), &repository()));
                    }
                },
                h2 { id: "new-project", "New project" }
                div { class: "fields",
                    label { class: "field",
                        span { "Name" }
                        input {
                            r#type: "text",
                            value: "{name}",
                            placeholder: "Customer portal",
                            oninput: move |event| name.set(event.value()),
                            onmounted: move |event| async move {
                                // Without it, the person clicks on the field.
                                let _ = event.set_focus(true).await;
                            },
                        }
                    }
                    label { class: "field",
                        span { "Repository" }
                        input {
                            r#type: "text",
                            value: "{repository}",
                            placeholder: "github.com/acme/portal",
                            spellcheck: "false",
                            autocapitalize: "off",
                            oninput: move |event| repository.set(event.value()),
                        }
                    }
                    ColorField { value: color(), on_pick: move |picked| color.set(picked) }
                }
                div { class: "row",
                    button {
                        r#type: "button",
                        class: "button plain",
                        onclick: move |_| on_close.call(()),
                        "Cancel"
                    }
                    button {
                        r#type: "submit",
                        class: "button primary",
                        disabled: is_nameless,
                        "Add project"
                    }
                }
            }
        }
    }
}

/// A line of text that is saved when the person is done with it.
#[component]
fn TextField(
    label: String,
    value: String,
    #[props(default)] placeholder: String,
    on_save: EventHandler<String>,
) -> Element {
    // As long as someone types, what others change must not get in between.
    let mut draft = use_signal(|| None::<String>);
    let shown = draft().unwrap_or_else(|| value.clone());
    let before = value;
    let save = use_callback(move |()| {
        if let Some(text) = draft.take() {
            let text = text.trim();
            if text != before {
                on_save.call(text.to_owned());
            }
        }
    });
    rsx! {
        label { class: "field",
            span { "{label}" }
            input {
                r#type: "text",
                value: "{shown}",
                placeholder,
                spellcheck: "false",
                autocapitalize: "off",
                oninput: move |event| draft.set(Some(event.value())),
                onblur: move |_| save.call(()),
                onkeydown: move |event| match event.key() {
                    Key::Enter => save.call(()),
                    Key::Escape => draft.set(None),
                    _ => {}
                },
            }
        }
    }
}

#[component]
fn ColorField(value: Color, on_pick: EventHandler<Color>) -> Element {
    rsx! {
        fieldset { class: "field",
            legend { "Colour" }
            div { class: "colors",
                for color in Color::ALL {
                    button {
                        r#type: "button",
                        "aria-label": color_name(color),
                        "aria-pressed": "{color == value}",
                        onclick: move |_| on_pick.call(color),
                        span { class: "square large {color_name(color)}" }
                    }
                }
            }
        }
    }
}

fn color_name(color: Color) -> &'static str {
    match color {
        Color::Teal => "teal",
        Color::Violet => "violet",
        Color::Rose => "rose",
        Color::Brown => "brown",
        Color::Olive => "olive",
        Color::Slate => "slate",
    }
}
