use dioxus::prelude::*;

pub const FAVICON: Asset = asset!("/assets/favicon.ico");
const FAVICON_SVG: Asset = asset!("/assets/favicon.svg");
const FAVICON_96: Asset = asset!("/assets/favicon-96x96.png");
const APPLE_TOUCH_ICON: Asset = asset!("/assets/apple-touch-icon.png");
const SITE_MANIFEST: Asset = asset!("/assets/site.webmanifest");
// Manifest icon URLs cannot use Dioxus's default content hashes because they
// are referenced from JSON instead of Rust-generated markup.
#[used]
static WEB_APP_ICON_192: Asset = asset!(
    "/assets/web-app-manifest-192x192.png",
    AssetOptions::builder().with_hash_suffix(false)
);
#[used]
static WEB_APP_ICON_512: Asset = asset!(
    "/assets/web-app-manifest-512x512.png",
    AssetOptions::builder().with_hash_suffix(false)
);
pub const GEIST_FONT: Asset = asset!("/assets/geist-latin-wght-normal.woff2");
const UI_SCRIPT: Asset = asset!("/assets/ui.js");
const THEME_COLOR: &str = "#1f2021";

/// Install the runtime selected by the entry point before mounting any routes.
///
/// # Panics
///
/// Panics if the provided service graph fails validation.
pub fn use_app_services(create: impl FnOnce() -> crate::AppServices) {
    use_context_provider(|| {
        let services = create();
        services
            .validate()
            .unwrap_or_else(|problem| panic!("invalid service graph: {problem}"));
        services
    });
}

#[component]
pub fn AppHead(stylesheet: Asset) -> Element {
    let geist_font_face = format!(
        "@font-face {{ font-family: 'Geist Variable'; src: url('{GEIST_FONT}') format('woff2'); font-style: normal; font-weight: 100 900; font-display: swap; }}",
    );
    rsx! {
        document::Link { rel: "icon", r#type: "image/svg+xml", href: FAVICON_SVG }
        document::Link {
            rel: "icon",
            r#type: "image/png",
            sizes: "96x96",
            href: FAVICON_96,
        }
        document::Link { rel: "shortcut icon", href: FAVICON }
        document::Link {
            rel: "apple-touch-icon",
            sizes: "180x180",
            href: APPLE_TOUCH_ICON,
        }
        document::Link { rel: "manifest", href: SITE_MANIFEST }
        document::Meta { name: "theme-color", content: THEME_COLOR }
        document::Link {
            rel: "preload",
            href: GEIST_FONT,
            r#as: "font",
            r#type: "font/woff2",
            crossorigin: "anonymous",
        }
        document::Style { {geist_font_face} }
        document::Stylesheet { href: stylesheet }
        document::Script { src: UI_SCRIPT }
    }
}
