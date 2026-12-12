# Terminal renderer bridge

`bridge-source.js` imports xterm and FitAddon. `bun run build:terminal` generates
the ignored `crates/runtime-web/assets/terminal.bundle.js`, including its CSS.
Both runtimes load the same bundle on first use. Each mounted terminal uses
one Dioxus channel. Rust sends the element ID first, then byte arrays for
output, action names for controls and JSON null to close. The renderer sends
typed events back on the same channel. Run `bun run test:terminal` to check
session cleanup, message ordering and source links.

Keep xterm unless a measured emulation or complex-script problem justifies a
replacement. A renderer change needs source-link/disposal compatibility, compressed
payload and startup measurements, plus real mobile IME, keyboard, selection,
scrolling and resize checks. A different browser renderer does not reduce server
PTY work. See [browser acceptance](../../../../docs/testing.md#browser-acceptance).
