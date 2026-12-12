# Contributing to Syntaxis

A useful bug report starts with **where the project runs**. A terminal on a
phone might be connected to a Linux server, running inside the browser, or
using Termux through the Android shell. That distinction changes how we
reproduce a problem.

## Report a bug

Include the app and version or commit, browser and device, and the shortest
steps that reproduce the problem. Describe what you expected and what happened.
For editor problems, mention whether you used a device folder, private browser
storage or a server directory. For Android, include Local or Remote.

A small sample project is often more useful than a full log. Remove credentials,
private code, pairing tokens and preview share URLs from reports and screenshots.

## Run the app locally

Follow the [development setup](docs/development.md#setup), then run the recipe
for the app you want to change from the repository root.

```sh
just serve-server                 # self-hosted app on loopback
just serve-browser 127.0.0.1 8081 # standalone app on a second port
```

Use a disposable workspace when testing commands, Git operations or deletion.
The server runs commands with the permissions of the user running Syntaxis.
The standalone app can write to folders you grant it. See the
[security model](docs/security.md) and [runtime comparison](docs/runtimes.md).

## Find the right code

| If you're changing… | Start in |
| --- | --- |
| Home, routes, navigation or the document head | `crates/app-shell` |
| Files, Git, Terminal, Preview or AI interactions | The corresponding `crates/module-*` crate |
| Reusable visual components | `crates/ui` |
| Terminal rendering or shared browser APIs | `crates/runtime-web` |
| Server transport or native operations | `crates/runtime-remote` and the relevant `*-host` crate |
| Browser storage or Linux guest integration | `crates/runtime-browser` and the relevant `*-browser` crate |

Keep shared UI in one place. Expose runtime differences through capabilities
or optional ports. For example, both apps render the same terminal while each
adapter connects it to a different process. The [architecture guide](docs/architecture.md)
explains these boundaries. For Pi upgrades, follow the [maintenance checklist](docs/pi-maintenance.md).

## Check your change

- Reproduce the bug and add a regression test where practical. For long-running
  operations, check what happens on cancellation, disconnect and retry.
- For shared UI, try both apps on a narrow touch screen and with a desktop
  keyboard. Include a screenshot for visible changes.
- Use the [testing guide](docs/testing.md) to choose focused checks.
  `just architecture` checks crate boundaries. `just qa` applies formatting and
  lint fixes before running checks and tests. Review the resulting diff.
- For performance work, record the workload, build profile and before/after
  measurements. Distinguish time spent in the browser from time spent on the host.

## Open a pull request

Describe the user problem, the affected runtimes, the checks you ran and any
remaining limitations. Keep unrelated edits separate. Update the user guide
when setup, behavior or storage changes.

Discuss breaking changes, major architectural work or substantial new
dependencies before investing heavily in them. In review, explain the impact
of a concern and distinguish a required fix from a suggestion. Be kind to the
person on the other side of the conversation.
