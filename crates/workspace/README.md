# syntaxis-workspace

Platform-neutral workspace contracts shared by the Dioxus client, server, mocks,
and host runtime. This crate owns serializable records, runtime capabilities,
safe errors, relative paths, file versions, change events, and operation traits.

This crate compiles into the web WASM client. Persistence and filesystem watching
belong to the runtime adapters.
