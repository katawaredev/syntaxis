use std::{fs, path::Path};

// Cargo runs build scripts from the package root. Only dx generates the CSS,
// but asset! also needs an existing file for plain Cargo builds.
pub fn prepare() {
    println!("cargo:rerun-if-changed=../../tailwind.css");
    let output = Path::new("assets/tailwind.css");
    fs::create_dir_all("assets").expect("create app assets directory");
    if !output.exists() {
        fs::File::create(output).expect("create Tailwind placeholder");
    }
}
