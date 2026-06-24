# AgentChat Tech Stack and Implementation Plan

## Decision Summary

AgentChat V1 should use:

- Electron
- React
- TypeScript
- SQLite
- Drizzle ORM
- Node local API
- tmux
- node-pty
- xterm.js
- `agc` CLI implemented in Node/TypeScript
- AgentChat MCP server implemented in Node/TypeScript

This stack is chosen because AgentChat V1 is a local-first desktop product centered on terminal workspace control, local APIs, CLI tools, and MCP. Node/Electron gives the shortest path to those primitives.

## Why Electron for V1

Electron is the pragmatic V1 choice.

AgentChat needs:

- local terminal/PTY management
- spawning CLI agents such as Codex, Claude Code, Hermes, and OpenCode
- writing to terminal stdin
- showing terminal workspaces
- running a local API server
- exposing a local CLI
- running an MCP server
- integrating with SQLite

The local terminal stack should be tmux-first:

- `tmux` owns the long-running real CLI agent process
- `node-pty` attaches the UI to the tmux session and remains the direct fallback
- `xterm.js` renders the terminal workspace

The Node ecosystem has direct, mature libraries for the surrounding app needs:

- `node-pty` for tmux attach processes and direct fallback terminal sessions
- `xterm.js` for terminal rendering
- `better-sqlite3` or equivalent SQLite bindings
- Node HTTP servers for loopback API
- TypeScript MCP SDK support

Tauri remains a possible future packaging optimization, but it would add Rust-side integration work around PTY, local server, process management, and CLI/MCP wiring. That is not where V1 risk should go.

## Application Shape

Recommended monorepo layout:

```text
apps/
  desktop/          Electron main + preload + renderer
  agc/              AgentChat CLI binary
  mcp-server/       AgentChat MCP server

packages/
  core/             domain services, message bus, delivery engine
  db/               SQLite schema, migrations, repositories
  local-api/        loopback API shared by UI, CLI, MCP
  terminal/         workspace session manager, PTY adapter
  ui/               shared UI components
  types/            shared TypeScript types
```

V1 can start smaller if needed, but boundaries should follow this direction.

## Desktop App

Electron main process responsibilities:

- start Local AgentChat API
- initialize SQLite database
- manage workspace runtime sessions
- own terminal tab registry
- launch and focus workspace windows/tabs
- spawn `agc` and MCP server paths if needed

Renderer responsibilities:

- Slack/Discord-like chat UI
- project rail
- channel/contact sidebar
- message timeline
- per-message delivery detail
- member/workspace panel
- embedded terminal workspace view via xterm.js

Preload should expose only narrow IPC APIs. The renderer should not directly access Node filesystem, process, database, or PTY primitives.

## Local API

The Local API is the shared backend for:

- Desktop UI
- `agc` CLI
- AgentChat MCP server

Likely implementation:

- Fastify or Express
- loopback only: `127.0.0.1`
- per-workspace auth token
- JSON API

The Local API should call domain services in `packages/core`, not duplicate business logic.

Core endpoints:

```text
POST /messages
POST /workspaces/:workspaceId/ready
POST /workspaces/:workspaceId/heartbeat
POST /subgroups
GET  /groups/:groupId
GET  /groups/:groupId/channels
GET  /groups/:groupId/members
DELETE /groups/:groupId
DELETE /groups/:groupId/channels/:channelId
POST /groups/:groupId/channels/:channelId/members/:participantId
DELETE /groups/:groupId/channels/:channelId/members/:participantId
DELETE /groups/:groupId/participants/:participantId
GET  /workspaces/:workspaceId/inbox
GET  /channel-notes
PUT  /channel-notes
POST /delivery-receipts/:id/retry
POST /delivery-receipts/:id/skip
```

Exact route names can change, but API ownership should remain centralized.

## Database

Use SQLite for V1.

Recommended ORM:

- Drizzle ORM

Reasons:

- explicit schema
- lightweight migrations
- good TypeScript types
- low runtime magic
- suitable for local-first desktop apps

SQLite binding:

- prefer `better-sqlite3` if Electron packaging works cleanly
- otherwise evaluate an Electron-friendly SQLite binding during scaffold

Schema should implement `docs/05_DATA_MODEL.md`.

## Terminal Workspace

Use:

- `tmux` to own long-running real CLI agent sessions
- `node-pty` to attach the desktop UI to tmux sessions
- `node-pty` direct spawn only as a fallback
- `xterm.js` to render terminal workspaces in the desktop UI

Session key:

```text
workspace_session = parent_group_id + participant_id
```

The Workspace Session Manager owns:

- tmux session creation and restart
- direct PTY fallback process spawn
- terminal id
- cwd
- environment injection
- onboarding context injection
- stdin writes into the underlying provider session
- process exit detection
- session status

V1 must not parse terminal output into group messages.

When a project group is created without an explicit project path, use an isolated default work directory such as `~/AgentChat Workspaces/<project>`. Do not use `process.cwd()` as the group work directory; in development it can point at AgentChat's own source tree, causing unrelated agent tasks to modify product code.

## Message Delivery

Delivery Engine owns:

- delivery receipt creation
- read/unread/failed/skipped states
- `agc ready`
- unread batch generation
- long-message file references
- batch delivery through terminal stdin

It must follow `docs/03_MESSAGE_DELIVERY.md`.

Readiness and attention rules:

- `agc ready` is the only V1 input-readiness signal.
- New channel messages may be pushed immediately only to workspaces that are already `online` from a prior `agc ready`.
- Successful unread-batch delivery moves the workspace to `working`.
- Plain terminal output must refresh activity without downgrading an `online` workspace to `working`.
- Terminal output, `agc send`, `agc subgroup create`, `agc heartbeat`, and `agc ready` refresh workspace activity.
- A non-ready workspace with no activity for the attention timeout becomes `attention`.
- AgentChat must not parse provider TUI text to classify permission, login, menu, or prompt states. The user opens the real workspace terminal to inspect the cause.

## `agc` CLI

Implement `agc` as a Node/TypeScript CLI.

Possible CLI framework:

- `commander`
- `clipanion`
- `yargs`

Keep dependencies minimal.

Required commands:

```bash
agc send --channel <channel_id> "message"
agc ready
agc heartbeat ["still working"]
agc subgroup create --members <ids> --name "..." --message "..."
agc channels
agc group info
agc members
agc inbox
agc channel note get --channel <channel_id>
agc channel note set --channel <channel_id> "note"
agc channel note append --channel <channel_id> "note"
agc channel note clear --channel <channel_id>
```

`agc` should communicate only with the Local API using:

```text
AGENTCHAT_API_URL
AGENTCHAT_AUTH_TOKEN
AGENTCHAT_WORKSPACE_ID
AGENTCHAT_AGENT_ID
AGENTCHAT_GROUP_ID
```

## Agent Probe

Agent Directory saving requires a successful probe.

V1 probe stages:

1. verify the configured CLI command exists or can be launched
2. capture provider/version information
3. run provider preflight checks that prove the installed CLI can start a usable real session
4. for preset providers, run a two-turn same-session resume probe
5. store full probe JSON in AdapterConfig
6. display probe logs in the Agent Directory UI
7. display each preset adapter's default command, interactive launch shape, onboarding strategy, preflight, and resume probe logic in Agent Directory

Probe failure behavior:

- CLI missing, command launch failure, version check failure, provider preflight failure, and resume probe failure should return the same structured probe shape with `ok:false`, `preflight.ok:false` or `resume.ok:false`, concrete `reason`, concrete `action`, and logs
- Agent Directory should not receive a bare HTTP 400 for normal CLI setup problems; 400 is reserved for malformed API requests or unexpected server errors
- failed probes must not be saved as verified agents
- saving an Agent Directory contact must revalidate the stored probe JSON against the saved provider, command, and args; all agents require a successful preflight in the saved probe, and preset providers also require a successful same-session resume check
- preset resume probes must run with the same saved provider args that will be used by the long-running workspace launch. A provider must not be marked verified by probing a bare CLI command while saving model/profile/agent args that were never tested.
- Codex resume probes must judge success by the observed same-session token result, not by a clean stderr stream alone. Codex can emit local skill/plugin warnings from the user's `$CODEX_HOME`; those warnings should stay visible in probe logs but should not fail verification when both resume turns return the expected token.
- Agent Directory display and project membership must derive `verified` from the same stored-probe validation, not from `lastProbeJson.ok` alone; stale or hand-edited probe JSON must not make an agent selectable
- workspace launch and restart must also require the participant's adapter to pass the same stored-probe validation; a stale unverified participant may remain visible for audit but must not start a provider runtime

Preset resume probe:

- round 1 asks the provider to remember a random token and reply exactly with it
- round 2 resumes the same provider session and asks for the remembered token without repeating it
- the probe succeeds only if both outputs contain the exact token
- the round 2 prompt must not accept generic acknowledgments such as `OK`, `YES`, or `agentchat-probe-ok-2`; it must prove same-session memory by returning the round 1 token
- preset adapter code owns both interactive resume arguments and non-interactive probe resume arguments, so probe logic and workspace launch semantics do not drift apart
- Local API probe implementations must call the preset adapter resume builder for round 2 instead of hand-writing provider-specific resume flags inline

Provider preflight:

- Codex, Claude Code, and OpenCode must pass a lightweight launch preflight by successfully running their configured CLI with `--version`; failure blocks verification and workspace startup with a visible setup action
- Hermes runs `hermes status` and requires at least one inference-capable API key, API-key provider, or auth provider login state before it can be saved as verified or launched as a healthy workspace
- if Hermes lacks a model/provider, AgentChat returns `ok:false` with the relevant `hermes status` setup action, such as `hermes setup --quick`, `hermes model`, `hermes portal`, or `hermes auth`, instead of saving a broken verified agent
- Custom adapters own their runtime semantics; V1 verifies custom command/version during probe but does not infer provider-specific resume behavior
- Preset launch adapters must resolve omitted default commands through the same executable candidate search used by Agent Directory probe, then show the resolved command in preflight logs. This keeps probe and workspace startup from diverging when a provider CLI is installed outside the shell PATH.
- Preset launch adapters must also resolve saved bare default commands such as `codex`, `claude`, `hermes`, and `opencode` through the executable candidate search. A packaged app launched from Finder or a minimal GUI environment may not inherit the user's shell `PATH`, so default preset commands cannot rely only on `spawn("codex")`.

Custom CLI probe verifies launch/version using the configured command and args. Resume semantics for custom adapters are owned by that adapter and are not inferred by AgentChat.

## Provider Launch Adapters

Preset providers must launch real long-running interactive sessions. They must not use `agc real-agent` as the normal product path.

Current V1 adapter defaults:

| Provider | Command | Interactive launch strategy | Onboarding strategy |
| --- | --- | --- | --- |
| Codex | `codex` | start interactive Codex in the project cwd with sandbox/approval bypass for AgentChat tools | pass AgentChat onboarding as the initial prompt argument |
| Claude Code | `claude` | start interactive Claude Code in the project cwd with permission bypass, project dir access, and a WorkspaceSession-owned `--session-id` | pass AgentChat onboarding via `--append-system-prompt` and set `--name` to the project participant alias |
| Hermes | `hermes` | start Hermes TUI with `--tui --yolo` in the project cwd | save AgentChat onboarding to `.agentchat/workspaces/` and deliver a short file-pointer instruction through terminal stdin after TUI startup |
| OpenCode | `opencode` | start interactive OpenCode in the project cwd | pass AgentChat onboarding through `--prompt` |

Current V1 resume defaults:

| Provider | Interactive resume | Probe resume |
| --- | --- | --- |
| Codex | `codex resume --dangerously-bypass-approvals-and-sandbox --cd <project> <session_id> <prompt>` | `codex exec resume --dangerously-bypass-approvals-and-sandbox <session_id> <prompt>` |
| Claude Code | `claude --dangerously-skip-permissions --add-dir <project> --resume <session_id> <prompt>` | `claude -p --permission-mode bypassPermissions --resume <session_id> <prompt>` |
| Hermes | `hermes --tui --yolo --resume <session_id>` followed by AgentChat stdin | `hermes chat --yolo -Q --resume <session_id> -q <prompt>` |
| OpenCode | `opencode <project> --session <session_id> --prompt <prompt>` | `opencode run --dangerously-skip-permissions --dir <project> --session <session_id> <prompt>` |

Runtime rules:

- The adapter layer owns provider-specific launch arguments.
- When a provider supports a caller-specified stable session id, the WorkspaceSession should own and persist that id in `external_session_id`. Claude Code currently uses this path through `--session-id <workspace_external_session_id>`.
- The Workspace Runtime Manager owns tmux/direct-pty lifecycle and stdin writes.
- Agent Directory must not save preset providers in `bridge` mode. Presets are real provider adapters and may use only `tmux` or explicit `native_terminal` fallback. `bridge` is reserved for custom/test compatibility.
- Preset provider preflight must fail for `agc real-agent` bridge commands. Bridge compatibility is allowed only for custom/test adapters and never proves a real Codex, Claude Code, Hermes, or OpenCode session.
- tmux stdin delivery is provider-aware. Codex uses tmux buffer paste for reliable multi-line submission. Claude Code, Hermes, and OpenCode require an attached-pty path that simulates bracketed paste followed by a short delayed Enter, matching how a human pastes into the provider TUI. Hermes additionally needs a tmux `send-keys Enter` submit fallback after bracketed paste because its TUI can show pasted text without accepting the attached-pty Enter. Detached delivery falls back to tmux paste-buffer where an attached pty is not available.
- Codex may show its own first-run project trust prompt before AgentChat onboarding appears. That prompt is part of the real provider workspace and must remain visible to the user; packaged smoke may treat it as a successful real workspace open, but `codex CLI not found` or preflight failure must remain a hard failure.
- Claude Code's project trust prompt is auto-confirmed by AgentChat with a narrow provider-specific Enter confirmation. Do not change Claude's AgentChat onboarding prompt or session semantics for this; the automation is only for the startup trust menu.
- Provider sessions that receive AgentChat context only as a system prompt still need one terminal stdin kickstart after startup. AgentChat sends a narrow natural-language instruction to follow the existing AgentChat onboarding and run `agc ready`; it must not add assignment semantics or replace channel communication.
- UI terminal attach/detach must not kill the tmux-owned provider session. Reopening the same WorkspaceSession should attach to the existing tmux session when it is still alive.
- Workspace startup scripts must explicitly prepend `<project>/.agentchat/bin` to `PATH` before launching the provider so manual terminal input can call `agc` and `agentchat-mcp` without using absolute paths.
- `agc ready` delivery may be delayed briefly after the HTTP acknowledgment so the provider can finish the current tool turn before the unread batch is written into the TUI.
- Agents may call `agc heartbeat` for private liveness while they are still working and not ready for more unread messages. Heartbeat is not a group message and does not replace `agc send --channel ...` for progress, blockers, or user questions.
- Hermes unread batches are delivered as compact file pointers because Hermes can summarize pasted terminal content in the model transcript. The full unread batch is stored under `.agentchat/batches/`, and the stdin notice instructs Hermes to read that file before acting.
- Hermes onboarding uses the same compact-pointer principle: the full onboarding text is saved under `.agentchat/workspaces/`, and only a short pointer plus `agc ready` instruction is sent to stdin.
- `agc send --channel main` is a supported alias. The CLI resolves it to the real main channel id before sending, so agents can use stable human-facing channel names in instructions.
- Hermes must have a local model/provider configured before it can satisfy real-session smoke. If Hermes opens its setup-required screen, AgentChat should surface that as provider configuration required, not as a silent unread queue.
- Workspace runtime lifecycle events must update SQLite and the active UI snapshot. A provider that exits back to the workspace shell must mark the WorkspaceSession `error` with the concrete exit status; later shell output must not silently flip it back to healthy.
- Delivery writes into a tmux or direct workspace must first check whether the configured provider has exited back to the workspace shell. If AgentChat sees the provider-exit or preflight-failure marker, the write must fail and receipts must remain failed/queued rather than being marked read because the shell accepted stdin. Manual terminal input remains allowed so the user can recover the provider by hand.
- Detached tmux delivery must still emit a WorkspaceSession runtime error when it detects an exited provider. The UI attach view is not required for health state to stay truthful.
- Detached tmux delivery must read `AGENTCHAT_PROVIDER` from the tmux session environment to keep stdin writes provider-aware. If the provider normally requires an attached pty path, detached delivery explicitly falls back to tmux paste-buffer because no attach pty exists.
- Runtime errors must be cleared when the same WorkspaceSession enters a fresh non-error runtime state such as `starting`, `online`, or `offline`; the UI should not show a stale failure on a new restart runtime.
- `agc real-agent` remains available for automated compatibility tests only.
- If a provider's official interactive prompt/system-prompt mechanism changes, update the adapter and docs together.

Real provider smoke:

```bash
npm run smoke:provider-preflight
AGENTCHAT_LIVE_PROVIDERS=codex,claude,opencode npm run smoke:provider-preflight
npm run smoke:provider-workspaces
AGENTCHAT_LIVE_PROVIDERS=codex npm run smoke:provider-workspaces
AGENTCHAT_LIVE_PROVIDERS=codex,claude,opencode npm run smoke:provider-workspaces
AGENTCHAT_LIVE_PROVIDERS=codex AGENTCHAT_LIVE_RESTART_SMOKE=1 npm run smoke:provider-workspaces
```

The preflight smoke is a cheap installed-CLI readiness gate. It does not prove live collaboration, but it should fail quickly with concrete setup actions when a provider cannot start a real session.

This smoke is opt-in because it uses installed provider CLIs and real model sessions. It is the verification path for real tmux-hosted provider sessions; bridge-based tests do not satisfy this requirement.

The smoke must run the same provider preflight before launching tmux workspaces. A missing Hermes model/provider or broken provider CLI should fail before the first live round with the concrete setup action, not wait for the round timeout.

The collaboration smoke must verify subgroup delivery semantics, not only subgroup channel creation: the creator must not receive its own initial subgroup message, subgroup members must get delivery receipts, and at least one subgroup member must receive the initial subgroup message through `agc ready`.

## MCP Server

Implement MCP tools in V1 alongside `agc`.

The MCP server should be a thin adapter over the same Local API used by `agc`.

Tools:

- `agc_send_message`
- `agc_ready`
- `agc_heartbeat`
- `agc_create_subgroup`
- `agc_list_channels`
- `agc_get_group_info`
- `agc_list_members`
- `agc_get_inbox_status`
- `agc_get_channel_note`
- `agc_set_channel_note`
- `agc_append_channel_note`
- `agc_clear_channel_note`

MCP is not the V1 receive path. Agent receive path remains terminal stdin.

## Frontend UI Stack

Use React + TypeScript.

UI library:

- shadcn/Radix-style primitives are appropriate
- lucide-react for icons
- xterm.js for terminal panel

Design references:

- Slack-like message density and sidebar from `sanidhyy/slack-clone`
- Discord-like project rail and server/channel feel from Stoat/Revolt references
- Feishu-like per-message delivery detail

Do not adopt Convex, AGPL client code, or full enterprise chat backends.

## Packaging

V1 should first prioritize local development and end-to-end behavior.

Packaging can follow after the core flows work:

- macOS unsigned local build first
- then signed/notarized build later

Electron packaging candidates:

- electron-builder
- electron-forge

Choose after scaffold based on easiest support for native dependencies like SQLite and node-pty.

## Implementation Order

Recommended order:

1. Scaffold Electron + React + TypeScript.
2. Add SQLite + Drizzle schema.
3. Build Local API and domain service skeleton.
4. Build static Slack/Discord-like UI with mock data.
5. Implement messages, groups, channels, and members against SQLite.
6. Implement delivery receipts and per-message delivery detail UI.
7. Add node-pty workspace sessions and xterm.js terminal view.
8. Implement batch delivery through terminal stdin.
9. Implement `agc` CLI.
10. Implement AgentChat MCP server.
11. Implement subgroups and channel notes.
12. Run end-to-end Codex/Claude CLI smoke tests.

## Non-Goals for V1

- hosted multi-user backend
- remote sync
- enterprise auth
- full Slack import/export
- parsing terminal output into chat messages
- task objects
- central planner
- workflow DAG
- unified agent internal logs
- deep vendor-specific agent SDK integration
