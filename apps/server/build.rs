use std::env;

#[path = "../tailwind.rs"]
mod tailwind;

fn main() {
    tailwind::prepare();
    println!("cargo:rerun-if-changed=src/wasm_stderr.c");

    // arborium-tree-sitter's allocation diagnostics reference the C `stderr`
    // global, but wasm32-unknown-unknown's libc does not export it. The parser
    // only touches this path immediately before aborting on allocation failure;
    // supplying the missing symbol keeps normal parsing self-contained in WASM.
    if env::var("TARGET").as_deref() == Ok("wasm32-unknown-unknown") {
        cc::Build::new()
            .file("src/wasm_stderr.c")
            .compile("syntaxis_wasm_stdio");
    }
}
