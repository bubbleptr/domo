# Domo

[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
![Bun](https://img.shields.io/badge/Bun-%3E%3D1.3-14151a?logo=bun&logoColor=white)
![Rust](https://img.shields.io/badge/Rust-1.99%2B-dea584?logo=rust&logoColor=white)
![Platform](https://img.shields.io/badge/platform-macOS-lightgrey)

English · [简体中文](README.zh-CN.md)

An always-on local personal cloud computer and coding advisor. You talk in a single, never-closing chat thread: `domo` (front-of-house) can run lightweight local `bash` commands gated by a safety classifier, or dispatch longer coding and operational tasks to named kitchen `teammates` running on `pi` or `codex`. Each teammate works inside its own persistent workspace across tasks (with network access enabled by default) and delivers results back via `submit_for_review`—surfacing summaries, screenshots, and output files inline in Chat, Inbox, and Tasks. `domo` checks deliveries against the dispatch goal and marks routine work complete, escalating anything that needs your judgment (`complete_task` / `Complete`).

<p align="center">
  <img src="docs/screenshots/chat.png" alt="Domo Chat view" width="49%" />
  <img src="docs/screenshots/tasks.png" alt="Domo Tasks board view" width="49%" />
</p>

## Architecture

- `daemon/` (`domod`): Bun + TypeScript daemon built on [`@aoa-dev/sdk`](https://www.npmjs.com/package/@aoa-dev/sdk) and SQLite.
- `client/` (`domo`): Native Rust desktop window built on [Rune](https://github.com/anomalyco/rune) with zero WebView.
- [`desktop/`](desktop/README.md) contains the experimental [NSH](https://nsh.dev) TSX client. Run `bun run desktop:test` for isolated checks or `bun run desktop:demo` for a fixture window. Rune remains the packaged client.

Design docs (written in Chinese) live under `docs/`: [spec](docs/spec.md), [local protocol](docs/protocol.md), [design system](docs/design-system.md), and [ADRs](docs/adr/).

## Prerequisites

- **OS**: macOS (used for Seatbelt sandboxing, `Domo.app` bundling, and `launchd` background service)
- **Bun**: `>= 1.3`
- **Rust**: toolchain pinned in [`client/rust-toolchain.toml`](client/rust-toolchain.toml) (`1.99.1`)
- **Kitchen runtimes (optional, as configured)**: local `pi` CLI and/or `codex` CLI (`>= 0.154`)

## Quick Start

```bash
git clone https://github.com/bubbleptr/domo.git
cd domo
bun install
bun run domod
```

In a second terminal, launch the native client:

```bash
cd client && cargo run
```

The client connects to `$DOMO_HOME/domo.sock` (`~/.domo/domo.sock` by default). On first run without a config, the client opens **Settings** so you can configure models, keys, and teammates.

To render fixture snapshots headlessly without starting `domod`:

```bash
cd client && cargo run -- --snap out.png --scene fixture
```

### macOS App Bundle & LaunchAgent

Build and install `~/Applications/Domo.app` (which automatically starts `domod` on launch):

```bash
scripts/build-app.sh
```

Keep `domod` running at login via `launchd` (logs go to `~/.domo/domod.log`):

```bash
scripts/launchd.sh save-keys   # Save API keys referenced in config.json into ~/.domo/env (0600)
scripts/launchd.sh install     # Stop any manually started domod first
scripts/launchd.sh status      # Also supports: restart, uninstall, install --dry-run
```

## Interface

- **Sidebar**: `Chat · Inbox · Tasks · Schedules · Agents`, with `Settings` (`⌘,`) at the bottom.
- **Chat**: Single continuous timeline (`Enter` sends, `Shift+Enter` inserts a newline; configurable to `⌘↵` in `Settings → General`), paged 50 items at a time. Supports pasting screenshots and dragging files (up to 20 MB per file, stored under `~/.domo/uploads/`). Completed deliveries inline result screenshots and clickable artifact chips directly inside `domo`'s message bubble.
- **Inbox**: Collects pending `Question` decision cards, `in_review` deliveries escalated to you for sign-off, and consecutive-failure alerts. Review cards stay open until handled (`Complete`, `Reply` into Chat with a task reference, or `Show in Tasks`).
- **Tasks**: 4-column board (`Queued · In progress · In review · Done`) that collapses to a list view on narrow windows. Distinguishes unstarted `Queued` / `Queued for <worker>` from workspace-bound `Waiting for <worker>`, and exposes `Answer in Chat`, `Complete`, `Stop`, `Discard`, `Continue`, and inline artifacts.
- **Schedules**: Lists active one-shot reminders and recurring cron schedules with one-click cancellation.
- **Agents**: Configure `domo` (model, thinking level, optional safety classifier model) and 1–8 named `teammates` (`Pi` or `Codex` runtime, model/effort, specialty description, and `Open folder` into `agents/<workspace>/`), with live running/queued task indicators.
- **Settings**: Modal with `General` (global summon hotkey, send key, `Monochrome` / `Warm Paper` themes), `Computer` (`workspacesDir`, `domod` status/logs/restart, `Experimental` switches), and `Vault` (API keys stored in `~/.domo/env` at `0600`; Vault displays `Saved` / `From environment` / `Missing` and never echoes secret values).
- **Global Hotkey**: `⌃⌥⌘D` summons and focuses Domo from any app (press again inside Domo to hide). Local UI preferences are stored in `~/Library/Application Support/dev.domo.app/prefs.json`.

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

MCP access is an experimental feature (off by default). Enable `MCP access` under `Settings → Computer → Experimental` (takes effect immediately without restarting), then register the stdio MCP server with Claude Code or any compatible MCP client:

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

# Rust client tests (includes headless Rune UI tests)
cd client && cargo test

# Client HTTP/SSE & Settings integration against a scripted domod
scripts/client-live-test.sh
```

## Roadmap

- Additional kitchen harnesses (such as Claude Code or `dsh`) alongside `pi` and `codex`.
- Retention and automatic cleanup policies for `~/.domo/uploads/` and `~/.domo/artifacts/`.

## Acknowledgments

- [`@aoa-dev/sdk`](https://github.com/bubbleptr/aoa) for the Inbox + Worker durable runtime foundation.
- [Rune](https://github.com/anomalyco/rune) for the native Rust desktop UI engine.
- UI icons from [Lucide](https://lucide.dev) (ISC, with Feather derivatives under MIT; see [`client/LICENSES/lucide.txt`](client/LICENSES/lucide.txt)).

## License

[MIT License](LICENSE)
