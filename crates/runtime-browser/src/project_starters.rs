use syntaxis_app_shell::{ProjectStarter, ProjectTemplate};

const NODE: &str = r#"npm init -y && npm pkg set "name=$SYNTAXIS_PROJECT_NAME" 'scripts.start=node index.js' && printf '%s\n' 'console.log("Hello, world!");' > index.js"#;
const RUST: &str = r#"mkdir src && printf '[package]\nname = "%s"\nversion = "0.1.0"\nedition = "2024"\n' "$SYNTAXIS_PROJECT_NAME" > Cargo.toml && printf '%s\n' 'fn main() {' '    println!("Hello, world!");' '}' > src/main.rs"#;
// Generators such as Next.js check the target's parent or rely on filesystem
// behavior provided by the guest disk. Copy their completed sources to /workspace.
macro_rules! staged {
    ($($command:expr),+ $(,)?) => {
        concat!(
            r#"(set -e; workspace=$PWD; entries=$(ls -A); if [ -n "$entries" ]; then echo 'The project folder is no longer empty.' >&2; exit 1; fi; stage=$(mktemp -d); trap 'rm -rf "$stage"' EXIT; target="$stage/$SYNTAXIS_PROJECT_NAME"; "#,
            $($command,)+
            r#"; cd "$workspace"; entries=$(ls -A); if [ -n "$entries" ]; then echo 'The project folder is no longer empty.' >&2; exit 1; fi; cp -R "$target/." .)"#
        )
    };
}

const PYTHON: &str = staged!(
    r#"syntaxis-install python; if ! command -v uv >/dev/null; then syntaxis-require-network; sudo apk add --repository "https://dl-cdn.alpinelinux.org/alpine/v$(cut -d. -f1,2 /etc/alpine-release)/community" uv; fi; uv init --app --no-package --vcs none --no-workspace --no-managed-python --python /usr/bin/python3 "$target""#,
);
const GO: &str = staged!(
    r#"mkdir "$target"; cd "$target"; "#,
    r#"if ! command -v go >/dev/null; then syntaxis-require-network; sudo apk add --repository "https://dl-cdn.alpinelinux.org/alpine/v$(cut -d. -f1,2 /etc/alpine-release)/community" go; fi; go mod init "example.com/$SYNTAXIS_PROJECT_NAME"; printf 'package main\n\nimport "fmt"\n\nfunc main() {\n\tfmt.Println("Hello, world!")\n}\n' > main.go"#,
);
const BUN: &str = staged!(
    r#"mkdir "$target"; cd "$target"; "#,
    r#"npm exec --yes --package=bun@1 -- bun init -y --no-install; npm pkg set "name=$SYNTAXIS_PROJECT_NAME""#,
);
const DJANGO: &str = staged!(
    r#"mkdir "$target"; cd "$target"; "#,
    r#"syntaxis-install python; python3 -m pip install --disable-pip-version-check --target "$HOME/.syntaxis-django" "Django>=5.2,<6"; PYTHONPATH="$HOME/.syntaxis-django" python3 -m django startproject config .; printf '%s\n' 'Django>=5.2,<6' > requirements.txt"#,
);
const SVELTEKIT: &str = staged!(
    r#"mkdir "$target"; cd "$target"; "#,
    r#"npx --yes sv@1.7.0 create --template minimal --types ts --no-add-ons --no-install --package-manager npm .; npm pkg set "name=$SYNTAXIS_PROJECT_NAME""#,
);
const ASTRO: &str = staged!(
    r#"mkdir "$target"; cd "$target"; "#,
    r#"npm create --yes astro@5 -- . --template minimal --no-install --no-git --no-ai --skip-houston --yes; npm pkg set "name=$SYNTAXIS_PROJECT_NAME""#,
);
const DIOXUS: &str = staged!(
    r#"mkdir -p "$target/src"; printf '[package]\nname = "%s"\nversion = "0.1.0"\nedition = "2024"\n\n[dependencies]\ndioxus = { version = "0.7.10", features = ["web"] }\n' "$SYNTAXIS_PROJECT_NAME" > "$target/Cargo.toml"; "#,
    "cat > \"$target/src/main.rs\" <<'SYNTAXIS_DIOXUS'\n",
    include_str!("../templates/dioxus.rs.in"),
    "SYNTAXIS_DIOXUS\n",
    r#"printf '%s\n' '/target' > "$target/.gitignore""#,
);

const HONO: &str = staged!(
    r#"mkdir "$target"; cd "$target"; npx --yes @hono/cli@latest init --template nodejs; npm pkg set "name=$SYNTAXIS_PROJECT_NAME""#,
);
const CLOUDFLARE: &str = staged!(
    r#"cd "$stage"; CI=1 npm_config_ignore_scripts=true npm create --yes cloudflare@2.75.4 -- "$SYNTAXIS_PROJECT_NAME" --category=hello-world --type=hello-world --lang=ts --no-deploy --no-git --no-agents --no-auto-update; rm -rf -- "$target/node_modules""#,
);
const TANSTACK_START: &str = staged!(
    r#"cd "$stage"; npx --yes @tanstack/cli@latest create "$SYNTAXIS_PROJECT_NAME" --blank --package-manager npm --no-git --no-install --yes"#,
);
const REACT_ROUTER: &str = staged!(
    r#"cd "$stage"; npx --yes create-react-router@latest "$SYNTAXIS_PROJECT_NAME" --yes --no-install --no-git-init"#,
);
macro_rules! dotnet {
    ($template:literal) => {
        dotnet!(concat!($template, " --no-restore"), "")
    };
    ($template:expr, $setup:literal) => {
        staged!(
            r#"if ! dotnet --list-sdks 2>/dev/null | grep -q .; then syntaxis-require-network; sudo apk add --repository "https://dl-cdn.alpinelinux.org/alpine/v$(cut -d. -f1,2 /etc/alpine-release)/community" dotnet10-sdk; fi; "#,
            r#"export TERM=dumb DOTNET_NOLOGO=1 DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_GENERATE_ASPNET_CERTIFICATE=false; "#,
            $setup,
            "dotnet new ",
            $template,
            r#" --name "$SYNTAXIS_PROJECT_NAME" --output "$target" </dev/null >"$stage/dotnet.log" 2>&1 || { cat "$stage/dotnet.log"; exit 1; }; cat "$stage/dotnet.log""#,
        )
    };
}

const ASPIRE: &str = dotnet!(
    "aspire-starter --skipRestore --no-https",
    r#"wget -T 20 -O "$stage/Aspire.ProjectTemplates.17.0.0.nupkg" https://api.nuget.org/v3-flatcontainer/aspire.projecttemplates/17.0.0/aspire.projecttemplates.17.0.0.nupkg; dotnet new install "$stage/Aspire.ProjectTemplates.17.0.0.nupkg" </dev/null >"$stage/install.log" 2>&1 || { cat "$stage/install.log"; exit 1; }; cat "$stage/install.log"; "#
);

const SOLID_START: &str = staged!(
    r#"cd "$stage"; CI=1 npx --yes create-solid@0.13.0 --project-name "$SYNTAXIS_PROJECT_NAME" --template basic --solidstart --v2 --ts; cd /workspace; npm --prefix "$target" pkg set "name=$SYNTAXIS_PROJECT_NAME""#
);
const SHADCN: &str = staged!(
    r#"cd "$stage"; CI=1 npx --yes shadcn@latest init --name "$SYNTAXIS_PROJECT_NAME" --template vite --yes; rm -rf -- "$target/node_modules""#,
);
const TAURI: &str = staged!(
    r#"CI=1 npm create --yes tauri-app@4.7.5 -- "$target" --template vanilla-ts --manager npm --identifier "com.example.$SYNTAXIS_PROJECT_NAME" --yes; npm --prefix "$target" pkg set "name=$SYNTAXIS_PROJECT_NAME""#
);
const VITE_PLUS: &str = staged!(
    r#"(cd "$stage"; npm create --yes vite@9.4.0 -- "$SYNTAXIS_PROJECT_NAME" --template vanilla-ts --no-interactive --no-immediate); "#,
    r#"npm --prefix "$target" pkg set "name=$SYNTAXIS_PROJECT_NAME" 'devDependencies.vite-plus=1.9.0' 'devDependencies.vite=npm:@voidzero-dev/vite-plus-core@8.4.0' 'scripts.dev=vp dev' 'scripts.build=tsc && vp build' 'scripts.preview=vp preview'"#,
);

const NEXTJS: &str = staged!(
    r#"npx --yes create-next-app@16 "$target" --app --ts --use-npm --yes --skip-install --disable-git"#
);
const EXPO: &str = staged!(
    r#"CI=1 npx --yes create-expo-app@latest "$target" --template blank-typescript --no-install --no-agents-md --yes; npm --prefix "$target" pkg set "name=$SYNTAXIS_PROJECT_NAME""#
);
const NUXT: &str = staged!(
    r#"CI=1 npm create --yes nuxt@3.36 -- "$target" --template v4 --packageManager npm --no-install --no-gitInit --no-modules; npm --prefix "$target" pkg set "name=$SYNTAXIS_PROJECT_NAME""#
);

macro_rules! vite {
    ($template:literal) => {
        staged!(
            r#"(cd "$stage"; npm create --yes vite@9.4.0 -- "$SYNTAXIS_PROJECT_NAME" --template "#,
            $template,
            r#" --no-interactive --no-immediate); npm --prefix "$target" pkg set "name=$SYNTAXIS_PROJECT_NAME""#,
        )
    };
}

pub(super) const fn starter(template: ProjectTemplate) -> ProjectStarter {
    use ProjectTemplate as T;
    let (description, command) = match template {
        T::Empty => ("Just a folder", None),
        T::Nodejs => ("Node.js package with a start script", Some(NODE)),
        T::DotnetConsole => ("C# console app", Some(dotnet!("console"))),
        T::Python => ("Python script and project metadata", Some(PYTHON)),
        T::Rust => ("Cargo binary starter files", Some(RUST)),
        T::Dioxus => ("Dioxus 0.7 web starter files", Some(DIOXUS)),
        T::Blazor => ("Blazor Web App", Some(dotnet!("blazor"))),
        T::Go => ("Go module with Alpine's Go toolchain", Some(GO)),
        T::Bun => ("TypeScript starter using Bun", Some(BUN)),
        T::Cloudflare => ("Worker source and Wrangler config", Some(CLOUDFLARE)),
        T::Shadcn => ("Vite + React with shadcn/ui", Some(SHADCN)),
        T::Vite => ("Vanilla TypeScript", Some(vite!("vanilla-ts"))),
        T::VitePlus => ("TypeScript with the local Vite+ CLI", Some(VITE_PLUS)),
        T::React => ("Vite + TypeScript", Some(vite!("react-ts"))),
        T::Vue => ("Vite + TypeScript", Some(vite!("vue-ts"))),
        T::SvelteKit => ("Minimal SvelteKit + TypeScript", Some(SVELTEKIT)),
        T::SolidStart => ("SolidStart 2 + TypeScript", Some(SOLID_START)),
        T::Nextjs => ("Next.js App Router + TypeScript", Some(NEXTJS)),
        T::Astro => ("Minimal Astro project", Some(ASTRO)),
        T::Nuxt => ("Nuxt 4 starter source", Some(NUXT)),
        T::TanstackStart => ("TanStack Start + React", Some(TANSTACK_START)),
        T::ReactRouter => ("Framework mode starter", Some(REACT_ROUTER)),
        T::Hono => ("Minimal Hono app for Node.js", Some(HONO)),
        T::AspNetApi => ("ASP.NET Core minimal API", Some(dotnet!("webapi"))),
        T::Aspire => ("Aspire solution starter files", Some(ASPIRE)),
        T::Django => ("Django project and requirements", Some(DJANGO)),
        T::Expo => ("Expo + TypeScript starter files", Some(EXPO)),
        T::Tauri => ("Desktop starter files", Some(TAURI)),
    };
    ProjectStarter {
        description,
        command,
    }
}

pub(super) fn prepare_initializer(command: &str, name: &str) -> String {
    let mut identifier = String::new();
    for part in name
        .split(|character: char| !character.is_ascii_alphanumeric())
        .filter(|part| !part.is_empty())
    {
        if !identifier.is_empty() {
            identifier.push('-');
        }
        identifier.push_str(&part.to_ascii_lowercase());
    }
    identifier.truncate(63);
    let mut identifier = identifier.trim_end_matches('-').to_owned();
    if identifier.is_empty() {
        identifier.push_str("my-project");
    } else if identifier.starts_with(|character: char| character.is_ascii_digit())
        || (matches!(command, RUST | DIOXUS) && rust_reserved_name(&identifier))
    {
        identifier.insert_str(0, "project-");
    }
    let requires_network = [
        BUN,
        DJANGO,
        HONO,
        CLOUDFLARE,
        SVELTEKIT,
        ASTRO,
        REACT_ROUTER,
        ASPIRE,
        SOLID_START,
        SHADCN,
        TAURI,
        NEXTJS,
        EXPO,
        NUXT,
        VITE_PLUS,
        TANSTACK_START,
        vite!("vanilla-ts"),
        vite!("react-ts"),
        vite!("vue-ts"),
    ]
    .contains(&command);
    let environment = format!("export SYNTAXIS_PROJECT_NAME='{identifier}'");
    if requires_network {
        format!(
            "{environment}; syntaxis-require-network || exit $?; export npm_config_maxsockets=4 npm_config_fetch_retries=2 npm_config_fetch_retry_mintimeout=1000 npm_config_fetch_retry_maxtimeout=3000 npm_config_fetch_timeout=20000; {command}"
        )
    } else {
        format!("{environment}; {command}")
    }
}

fn rust_reserved_name(name: &str) -> bool {
    matches!(
        name,
        "alloc"
            | "as"
            | "async"
            | "await"
            | "break"
            | "const"
            | "continue"
            | "core"
            | "crate"
            | "dyn"
            | "else"
            | "enum"
            | "extern"
            | "false"
            | "fn"
            | "for"
            | "gen"
            | "if"
            | "impl"
            | "in"
            | "let"
            | "loop"
            | "match"
            | "mod"
            | "move"
            | "mut"
            | "pub"
            | "ref"
            | "return"
            | "self"
            | "static"
            | "std"
            | "struct"
            | "super"
            | "test"
            | "trait"
            | "true"
            | "type"
            | "unsafe"
            | "use"
            | "where"
            | "while"
            | "abstract"
            | "become"
            | "box"
            | "do"
            | "final"
            | "macro"
            | "override"
            | "priv"
            | "try"
            | "typeof"
            | "unsized"
            | "virtual"
            | "yield"
            | "incremental"
            | "deps"
            | "examples"
            | "build"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uses_an_explicit_target_name_without_interpreting_folder_names_as_shell() {
        assert_eq!(
            prepare_initializer("npm init", "My App'; $(pwd)"),
            "export SYNTAXIS_PROJECT_NAME='my-app-pwd'; npm init"
        );
        assert!(prepare_initializer("npm init", "東京").contains("'my-project'"));
        assert!(prepare_initializer("cargo init", "2026").contains("'project-2026'"));
        let rust = starter(ProjectTemplate::Rust);
        assert!(prepare_initializer(rust.command.unwrap(), "std").contains("'project-std'"));
    }
}
