//! The interface of the Launchpad app, in the look that `DESIGN.md` describes.
//!
//! [`Screens`] draws what a [`client::View`] says and reports what the person does as an
//! [`Action`]. It knows nothing about windows or connections.

mod screens;

use data_encoding::BASE64;

pub use screens::{Action, Screens};

/// Styles and fonts, for the head of the page. Everything is in it, so nothing has to be loaded.
pub fn head() -> String {
    let font = |bytes: &[u8], range: &str| {
        format!(
            "@font-face {{ font-family: Inter; font-weight: 100 900; font-display: block; \
             src: url(data:font/woff2;base64,{}) format('woff2'); unicode-range: {range} }}\n",
            BASE64.encode(bytes)
        )
    };
    format!(
        "<style>{}{}{}</style>",
        font(
            include_bytes!("../fonts/inter-latin-ext-opsz-normal.woff2"),
            "U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, \
             U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C0, \
             U+2113, U+2C60-2C7F, U+A720-A7FF"
        ),
        font(
            include_bytes!("../fonts/inter-latin-opsz-normal.woff2"),
            "U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, \
             U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, \
             U+FEFF, U+FFFD"
        ),
        include_str!("style.css"),
    )
}
