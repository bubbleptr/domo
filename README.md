# Domo

[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
![Bun](https://img.shields.io/badge/Bun-%3E%3D1.3-14151a?logo=bun&logoColor=white)
![NSH](https://img.shields.io/badge/NSH-0.12.0-22334e)
![Platform](https://img.shields.io/badge/platform-macOS%2014%2B-lightgrey)

English · [简体中文](README.zh-CN.md)

An always-on local personal cloud computer and coding advisor. Talk to `domo` in global Chat or a separate conversation for each project. `domo` (front-of-house) can run lightweight local `bash` commands gated by a safety classifier, or dispatch longer coding and operational tasks to named kitchen `teammates` running on `pi` or `codex`. Each teammate works inside its own persistent workspace across tasks (with network access enabled by default) and delivers results back via `submit_for_review`, surfacing summaries, screenshots, and output files inline in Chat, Inbox, and Tasks. `domo` checks deliveries against the dispatch goal and marks routine work complete, escalating anything that needs your judgment (`complete_task` / `Complete`).

<p align="center">
  <img src="docs/screenshots/chat.png" alt="Domo Chat view" width="49%" />
  <img src="docs/screenshots/tasks.png" alt="Domo Tasks board view" width="49%" />
</p>

*Chat and Tasks in the legacy Rune client.*

## Architecture

- `daemon/` (`domod`): Bun + TypeScript daemon built on [`@aoa-dev/sdk`](https://www.npmjs.com/package/@aoa-dev/sdk) and SQLite.
- [`desktop/`](desktop/README.md) is the default desktop client. [NSH](https://nsh.dev) renders TSX as native views without a WebView. A local helper connects the UI to `domod` over a Unix socket.
- [`client/`](client/) keeps the previous Rust + Rune implementation for reference and rollback. Only this client requires the [pinned Rust toolchain](client/rust-toolchain.toml).

Design docs (written in Chinese) live under `docs/`: [spec](docs/spec.md), [local protocol](docs/protocol.md), [design system](docs/design-system.md), and [ADRs](docs/adr/).

## Prerequisites

- macOS 14 or later for `Domo.app`, Seatbelt sandboxing and LaunchAgent. Linux supports headless checks and GTK 4 desktop builds.
- [Bun](https://bun.sh) `>= 1.3` and [NSH CLI](https://nsh.dev) `0.12.0` on your `PATH`
- Xcode 26 or later to package the macOS app with its [Icon Composer icon](desktop/src/design/app-icon/Domo.icon).
- **Kitchen runtimes (optional, as configured)**: local `pi` CLI and/or `codex` CLI (`>= 0.154`)

## Quick Start

```bash
git clone https://github.com/bubbleptr/domo.git
cd domo
bun install --frozen-lockfile
bun run domod
```

From the repository root in a second terminal, connect to the running service.

```bash
bun run desktop:live
```

Both commands use `$DOMO_HOME/domo.sock` (default `~/.domo/domo.sock`). If you set `DOMO_HOME`, use the same directory in both terminals. On first launch, configure models and teammates in **Agents** and save keys in **Settings → Vault**.

To explore the UI without starting `domod`, run `bun run desktop:demo` after installing dependencies. The demo window uses in-memory sample data, registers no global shortcuts and sends no notifications.

### macOS App Bundle & LaunchAgent

Use `bun run desktop:package` to build a bundle for the current platform in `desktop/.nsh/package/`. To build and install `~/Applications/Domo.app`, run the following from the repository root.

```bash
scripts/build-app.sh
```

The installed app reuses an existing `domod` or starts one using the checkout and Bun executable from the build. Keep both in place. In **Settings → Computer**, use **Open log** to inspect the log or **Restart domod** to restart an idle service started by the app. For a manually started or `launchd` service, restart it the same way you started it.

Keep `domod` running at login via `launchd` (logs go to `~/.domo/domod.log`).

```bash
scripts/launchd.sh save-keys   # Save API keys referenced in config.json into ~/.domo/env (0600)
scripts/launchd.sh install     # Stop any manually started domod first
scripts/launchd.sh status      # Also supports: restart, uninstall, install --dry-run
```

## Interface

- **Sidebar**: `Chat · Inbox · Tasks · Schedules · Agents`, with `Settings` (`⌘,`) at the bottom.
- **Project Chat**: Global Domo Chat and each project keep separate conversations, drafts, live replies and model memory. They share the same Domo, task records and Inbox. Assigning a task leaves earlier messages in place. When upgrading from a mixed conversation, you can still read the old messages, but Domo starts with fresh context.
- **Chat**: Single continuous timeline (`Enter` sends, `Shift+Enter` inserts a newline; configurable to `⌘↵` in `Settings → General`), paged 50 items at a time. Supports picking, dropping or pasting files (up to 20 MB per file, stored under `~/.domo/uploads/`). Open a delivery in the `domo` message to preview images, documents or tables and send feedback.
- **Inbox**: Collects pending `Question` decision cards, `in_review` deliveries escalated to you for sign-off, and consecutive-failure alerts. Review cards stay open until handled (`Complete`, `Reply` into Chat with a task reference, or `Show in Tasks`).
- **Tasks**: 4-column board (`Queued · In progress · In review · Done`) that collapses to a list view on narrow windows. Distinguishes unstarted `Queued` / `Queued for <worker>` from workspace-bound `Waiting for <worker>`, and exposes `Answer in Chat`, `Complete`, `Stop`, `Discard`, `Continue`, and inline artifacts.
- **Schedules**: Lists active one-shot reminders and recurring cron schedules with one-click cancellation.
- **Agents**: Configure `domo` (model, thinking level, optional safety classifier model) and 1–8 named `teammates` (`Pi` or `Codex` runtime, model/effort, specialty description, and `Open folder` into `agents/<workspace>/`), with live running/queued task indicators.
- **Settings**: Modal with `General` (global summon hotkey, send key, `Default` / `Pixel Glow` / `Aqua` themes), `Computer` (`workspacesDir`, `domod` status, logs and managed restart, `Experimental` switches), and `Vault` (API keys stored in `~/.domo/env` at `0600`; Vault displays `Saved` / `From environment` / `Missing` and never echoes secret values).
- **Window and notifications** — `⌃⌥⌘D` shows Chat and focuses the input. Press it again to hide the window. On macOS, closing the window keeps Domo running. Grant notification permission to receive alerts while the window is out of focus. Clicking an alert returns to Chat.
- **Preferences** — NSH Storage keeps your shortcut, send key, theme, task view, dismissed alerts and sidebar layout locally. On macOS the live client imports missing preferences once from `~/Library/Application Support/dev.domo.app/prefs.json`, leaving the original file intact.

## Configuration & Security Model

Daemon configuration lives in `~/.domo/config.json` (override directory with `DOMO_HOME`):

```json
{
  "teammates": [
    {
      "name": "coder-1",
      "description": "Backend APIs & SQLite",
      "runtime": "pi",
      "pi": { "thinking": "high" }
    },
    {
      "name": "codex-1",
      "description": "CLI & heavy refactors",
      "runtime": "codex",
      "codex": { "effort": "high" }
    }
  ],
  "workspacesDir": "~/.domo-workspaces",
  "models": {
    "domo": { "provider": "anthropic", "modelId": "claude-haiku-5-5", "apiKeyEnv": "ANTHROPIC_API_KEY" }
  }
}
```

- **Workspace layout** (`workspacesDir`, defaulting to `~/.domo-workspaces` outside `~/.domo`):
  - `domo/` (`0700`): Default read-only browsing working directory for front-of-house `domo`.
  - `agents/<workspace>/` (`0700`): Persistent per-teammate working directory across tasks (clones, build caches, and environments stay intact across task completion, failure, or discard).
  - `.codex-home/` (`0700`): Isolated `CODEX_HOME` shared by Codex teammates.
- **Two-layer confinement**:
  - Kitchen teammates (`pi` and `codex`) run with network access and zero command approval prompts, strictly confined to writing inside their own persistent workspace (and `tmpdir`). macOS Seatbelt (`sandbox-exec` with non-login `zsh -fc`) and harness rules hard-block outside-workspace writes and all access to `~/.domo`, `<workspacesDir>/domo`, `<workspacesDir>/.codex-home`, and `~/.codex` (plus `~/.pi/agent/auth.json` for Pi).
  - Front-of-house `domo` has read-only inspection tools plus classifier-gated `bash` / `bash_status` / `bash_kill` (auto-backgrounding after a short wait). Commands classified as `unsure` or timed out emit a non-blocking `Approval` card (`chatSettles: false`) without pausing the main chat stream.
- **Key isolation**: API keys referenced by `models.domo.apiKeyEnv`, `models.classifier.apiKeyEnv`, and `codex.apiKeyEnv` are read on startup and stripped from `process.env` so kitchen subprocesses never inherit them. No HTTP endpoint, SSE event, log, or feed item echoes key values.

## Using Domo from Claude Code (MCP)

MCP access is an experimental feature (off by default). Select `Enable MCP` under `Settings → Computer → Experimental` and save the change, then register the stdio MCP server with Claude Code or any compatible MCP client:

```bash
claude mcp add --scope user domo -- bun /path/to/domo/daemon/src/main.ts mcp
```

`main.ts mcp` connects over `$DOMO_HOME/domo.sock` (or `DOMO_PORT` + `~/.domo/token`) without starting a daemon or reading keys. Pass `-e DOMO_HOME=...` if using a custom directory. Exposed tools:

| Tool | Purpose |
| --- | --- |
| `inspect_tasks` | List teammates and tasks (status, summary, artifact paths, open questions) |
| `dispatch_task` | Dispatch a task (`via: "mcp"`; notifies via feed notice and system notification without waking `domo`) |
| `append_task` | Add instructions or rework (supports `interrupt` and resuming `in_review` / `completed` / `dead` tasks) |
| `wait_task` | Wait for a task to need input, deliver, fail, stall, or close (300s default, 1500s max; supports MCP Tasks `io.modelcontextprotocol/tasks` + form elicitation) |
| `list_decisions` | List open teammate `Question` cards |
| `answer_question` | Answer a teammate's `Question` card (`Approval` cards are rejected and can only be approved in the Domo UI) |

## Kitchen Harnesses

- **Pi (`runtime: "pi"`)**: Runs local `pi --mode rpc` subprocesses via `HarnessRuntime`, inheriting `~/.pi` (auth, custom providers, skills, extensions, MCP) while persisting sessions under `<workspacesDir>/agents/<workspace>/.pi-sessions/`. Injects a minimal bridge extension exposing only `submit_for_review` and `ask_user`, and enforces write confinement via Seatbelt + `tool_call` hooks (see [ADR-0001](docs/adr/0001-separate-front-pi-and-kitchen-harnesses.md)).
- **Codex (`runtime: "codex"`)**: Runs `codex app-server` (`codex-cli >= 0.154`) under a pinned `domo` permission profile with `approval_policy="never"`. Supports ChatGPT login via a separate token broker on `~/.codex` (workers only receive the access token) or API key login written to `.codex-home/auth.json` (`0600`).

## Testing

```bash
# Daemon typecheck and tests (uses scripted models, fake clocks, and temp dirs)
bun run typecheck
bun test daemon

# NSH types, headless UI and isolated bridge tests, then release builds of App.tsx and Live.tsx
bun run desktop:check
bun run desktop:test
bun run desktop:build
```

The desktop tests use fixtures and a scripted service on a temporary socket. See the [desktop guide](desktop/README.md) for layout snapshots and platform checks. For the legacy fallback, run `(cd client && cargo test)`.

## Retention and task budgets

Optional `config.json` defaults: `retention: { "base": "main", "branchDays": 30, "artifactDays": 90 }` and `taskBudget: { "maxRuns": 20 }`. Use positive integers and restart to apply. Each hour, idle teammate checkouts drop local `domo/*` branches first observed merged into the local base more than 30 days ago, provided the tip remains unchanged, merged and not checked out. Current `task/*` branches and remotes are untouched. Task snapshots older than 90 days expire unless open or recent tasks, recent messages or unresolved cards still reference them. Older history may link to expired files. Send `SIGUSR2` only to a configured daemon running this version to request an early sweep.

Before run 21, including revisions, retries and automatic nudges, the task pauses in `awaiting_user`. On the **Run limit** card, grant another 20 runs to resume with the original input, or discard the task. Counts survive a restart. Chat and MCP cannot approve an extension.

## Roadmap

- Additional kitchen harnesses (such as Claude Code or `dsh`) alongside `pi` and `codex`.
- Retention and automatic cleanup policies for `~/.domo/uploads/`.

## Acknowledgments

- [`@aoa-dev/sdk`](https://github.com/bubbleptr/aoa) for the Inbox + Worker durable runtime foundation.
- [NSH](https://nsh.dev) for the native TSX desktop runtime.
- [Rune](https://github.com/anomalyco/rune) for the original Rust client.
- UI icons from [Lucide](https://lucide.dev) (ISC, with Feather derivatives under MIT; see [`client/LICENSES/lucide.txt`](client/LICENSES/lucide.txt)).

## License

[MIT License](LICENSE)
