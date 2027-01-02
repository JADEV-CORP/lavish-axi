# Changelog

## Unreleased

### Security

- **No Mermaid in the whiteboard.** The whiteboard converts diagrams with `@excalidraw/mermaid-to-excalidraw` 3.6.0, which no longer needs Mermaid. This clears the 16 Mermaid alerts. New pages load Mermaid 11.17.2 from the CDN instead of 11.15.0. `ws` 8.23.4 fixes four denial-of-service advisories in the server.

### Changed

- **Whiteboard layout.** Diagrams open with new node sizes, spacing and arrow routes. Gantt charts, quadrant charts and timelines are now editable shapes. Scenes you already saved stay as they are.
- **Faster commands.** Commands such as `lavish --version` and `lavish playbook` start about twice as fast: the CLI loads `express` only when it starts the server.

### Fixed

- **Versions keep the page and its history.** A restore refuses, and changes nothing, when what the page holds now cannot be saved first: saving is off, the page is over 10 MB, or the limit is 1 version. A damaged or missing version list no longer makes the next save delete the stored versions.
- **Two saves at once.** When the server and the CLI save a page at the same moment, both versions stay. A restore also repairs a damaged stored copy of the current page before it overwrites that page, and replaces the page in one step.
- **Session state survives a crash.** `state.json` is replaced in one step, so a crash or a reader never finds half a file. It is now readable by its owner only.

## 1.2.2 (2026-12-11)

### Security

- **Dependencies.** Clears 36 Dependabot alerts, including the critical ones in `cross-spawn` and `proxy-addr`. `cross-spawn` 7.1.2, `express` 5.3 (with fixed `body-parser`, `proxy-addr` and `qs`), `undici` 7.30.3 and `ws` 8.23.1 for the server. In the whiteboard bundle, narrow overrides for `lodash-es`, `nanoid` and `katex`. Mermaid stays pinned at 11.12.1 for the whiteboard converter. Its advisories wait on the converter 3.x upgrade, and until then it runs only inside the sandboxed whiteboard frame.

### Changed

- **TOON output.** An empty array is now `key: []`, or a bare `[]` at the root, as in `@toon-format/toon` 2.3.0.

## 1.2.1 (2026-12-03)

### Fixed

- **Skill command.** The lavish skill runs `lavish` from PATH instead of `npx -y @jadev-corp/lavish`. The package is not on npm yet, so the `npx` call returned a 404.

## 1.2.0

Upstream base: [lavish-axi](https://github.com/kunchenguid/lavish-axi) 0.1.100.

### Changed

- **Server discovery stays on loopback.** The CLI looks for a running server on its configured host and loopback only. Set `LAVISH_AXI_DISCOVER_ALL_INTERFACES=1` to also probe every local address, which only matters for a server from 0.1.77 or older. The sweep could reach VPN and tunnel addresses and trip endpoint-security tools (upstream 0.1.99).

### Added

- **Public session URL.** `LAVISH_AXI_PUBLIC_URL` sets the origin of session links behind a reverse proxy, for example `https://lavish.example.test`. Its hostname is allowed automatically. Reopening a page from the gallery uses it too. An invalid value stops the server from starting (upstream 0.1.100).

### Fixed

- **Restoring a version.** A save the server was still reading when you restored could become the newest version, so the history showed old content the page no longer held. Restoring also no longer shows the agent as working on your notes.

## 1.1.0 (2026-11-26)

A page is now your own local Artifact: it starts from a template, remembers what you enter, asks the agent, takes and saves files, and keeps every version. The gallery lists every page. Everything stays on your machine. Still based on [lavish-axi](https://github.com/kunchenguid/lavish-axi) 0.1.98.

### Added

- **Templates.** `lavish new <type> [file]` writes a ready page in the Lavish design: `decision`, `brainstorm`, `dashboard`, `report`, `tracker` or `slides`. Each is wired to the features below, and a comment at its top says what each part does. The file defaults to `.lavish/<type>-<date>.html` and is never replaced without `--force`. `lavish new` lists the types; `lavish design`, `lavish --help` and the playbooks point agents to it.
- **Gallery.** The server's root URL lists every page this machine opened, with title, folder, last change and status (waiting for you, answered, ended), plus search, filters and pins. One click opens a page, and reopens an ended one. `lavish gallery` opens it, and so does `lavish` alone at a terminal.
- **Versions.** Every saved change of a page is kept, 50 per page and 25 MB per page by default. **More > Versions** shows any version read-only, compares two by text or HTML, and restores one after a confirmation. Agents use `lavish versions <page>` with `--show <n>` or `--restore <n>`. Images and styles beside the page are not versioned. `LAVISH_AXI_VERSIONS=0` stops recording.
- **Page storage.** `window.lavish.store` keeps JSON per page through reloads and server restarts (1 MB a value, 5 MB a page). `lavish data <page>` prints it for the agent; `--clear --yes` deletes it.
- **Ask the agent.** `await window.lavish.ask(question, { data })` sends a question at once and resolves with the agent's reply. The agent gets it from `lavish poll` as a prompt tagged `ask` and answers with `lavish reply <page> --ask <id>`. With no agent listening it fails at once with `NO_AGENT`.
- **Machine policy.** `lavish policy --share off --update-check off` turns off page sharing and the npm update check for a user, for a company that does not allow either. With sharing off, `lavish share` fails with `SHARE_DISABLED`, the review window refuses to publish, and its **Publish link** menu item and palette entry are gone. A policy file that cannot be read turns both off. See [docs/jadev-fork.md](docs/jadev-fork.md#machine-policy).
- **Files in and out.** `window.lavish.files.pick()` lets the reader choose images, PDFs or text files, and the agent gets their local paths. `window.lavish.download(name, content)` saves a file through the browser after a click.

## 1.0.0 (2026-11-26)

First release of `@jadev-corp/lavish` on npm. It is based on [lavish-axi](https://github.com/kunchenguid/lavish-axi) 0.1.98 by Kun Chen, under the MIT license. Upstream's release history is in [its changelog](https://github.com/kunchenguid/lavish-axi/blob/main/CHANGELOG.md). Every change this build makes to upstream is described in [docs/jadev-fork.md](docs/jadev-fork.md).

### Added

- **npm package.** Install with `npm i -g @jadev-corp/lavish`. The command is `lavish`; `lavish-axi` stays as an alias. `LAVISH_AXI_*` variables and the `~/.lavish-axi` state directory are unchanged.
- **`lavish update`.** Upgrades from npm the way the package was installed. Open reviews show **Update** when npm has a newer version. A 1.0.0 CLI replaces a running 0.1.98-jadev.N server the next time a review opens, unless a review or poll is still active.
- **Queue all.** Every page with questions ends with a bar: a count of answered questions, links to the open ones, **Copy**, **Queue all answers** and **Queue all and send**. It carries a note for the whole page, and each question without a text box gets **Add note**. Copy still works when the browser refuses the clipboard: the text is shown selected for Cmd+C.
- **draw.io diagrams.** `lavish diagram <file.drawio>` renders a static SVG that follows light and dark mode and stays editable in draw.io, plus a PNG preview for the agent to check. A `.mmd` Mermaid file becomes an editable `.drawio` first.
- **Opening beside the chat.** In T3 Code the review opens in the thread's preview panel. In VS Code, with `LAVISH_AXI_OPEN=panel`, Copilot's agent chat opens it in the integrated browser.
- **Brainstorm playbook.** `lavish playbook brainstorm` shapes a thinking session: the problem, a diagram, three to five options with fit scores, Go / Maybe / No with notes, and numbered rounds.

### Removed

- **GitHub update check.** The server no longer fetches this repository to look for a newer version; it asks the npm registry. The old `update-check.git` folder in the state directory can be deleted.
- **Lean package.** No telemetry code: `LAVISH_AXI_TELEMETRY` and `LAVISH_AXI_UMAMI_*` are no longer read. The upstream marketing video, release tooling and maintainer-only files are gone from the repository and the tarball.
