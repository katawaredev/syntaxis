# Browser AI

The standalone browser app uses the shared chat interface. It talks to the
pinned native Pi agent over JSONL RPC inside unkernel. Pi runs in `/workspace`,
the same folder used by the editor and terminal. Listing chats in a project
that has never started Linux can use the browser's guest-disk registry.
Opening a chat or Provider accounts for the
first time downloads and installs the two bundled toolchains. They persist on
the project's guest disk. When the app updates its pinned Pi version, it
installs that version separately and continues using the project's existing
chats and credentials.

AI needs the same browser support as the terminal: JSPI and a cross-origin
isolated page. On browsers without it, AI actions report that the browser
cannot run unkernel.

The browser runtime keeps guest-disk identity by directory handle where
supported. When a browser cannot clone handles into IndexedDB, it uses a stable
workspace key so the same project's Pi sessions and credentials remain available.

## Sign in

Open **AI → Settings → Provider accounts** and choose a sign-in method. For
subscription sign-in, the dialog links to the provider's sign-in page and shows
any device code or follow-up prompt Pi needs. For Codex, use device-code sign-in
when your account supports it. The dialog keeps the same code while the guest
retries brief connection failures during approval checks. For flows that use a
loopback callback, paste the final redirect URL into the dialog when Pi asks for it.

Pi keeps credentials on the project's guest disk. Return to chat after sign-in
or sign-out to load the updated models. Any in-progress reply can finish using
its existing session before it picks up the change.

The local and demo Syntaxis relays allow the pinned Pi providers' reviewed
[public API and sign-in hosts](../services/wisp/provider-hosts.mjs).
Before subscription OAuth, the default hosted relay's `/health` endpoint is
checked for up to 90 seconds so a sleeping instance can wake. If it does not
become healthy, retry sign-in to start a fresh check.
For Azure OpenAI deployments, private GitHub Enterprise domains, and other
custom endpoints, configure a trusted relay in **Settings → Wisp relay**.
Reload the browser app after changing the relay.
Subscription buttons are disabled when the guest has no configured relay or
the development relay is unreachable. For local development, launch with
`just serve-browser` and open its loopback URL. Leave the relay field blank to
use the workspace setting or the development or deployment default. If Codex
sign-in reports a connection failure to `auth.openai.com`, use the error code
shown when available and check that the selected relay allows HTTPS to that host.

## Sessions and notifications

Chats, settings, and credentials persist on the project’s guest disk. Open the
same project after reload to resume a chat. Reload ends active guest processes.
The notification bell on Home and in workspaces shows guest terminal exits and
Pi completion, errors, or requests for input while another view is open. The
bell is local to the current browser tab.

Guest processes share the same Linux user and can read that user's Pi files.
Removing a project together with its files also removes its guest disk.
See [Unkernel](browser-unkernel.md) for tools and networking.
