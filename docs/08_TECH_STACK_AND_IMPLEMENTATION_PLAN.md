# AgentChat Tech Stack and Implementation Plan

## Decision Summary

AgentChat V1 should use:

- Electron
- React
- TypeScript
- SQLite
- Drizzle ORM
- Node local API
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

The Node ecosystem has direct, mature libraries for these needs:

- `node-pty` for terminal sessions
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
- manage PTY sessions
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
POST /subgroups
GET  /groups/:groupId
GET  /groups/:groupId/channels
GET  /groups/:groupId/members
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

- `node-pty` to spawn CLI agents
- `xterm.js` to render terminal sessions in the desktop UI

Session key:

```text
workspace_session = parent_group_id + agent_id
```

The Workspace Session Manager owns:

- process spawn
- terminal id
- cwd
- environment injection
- onboarding context injection
- stdin writes
- process exit detection
- session status

V1 must not parse terminal output into group messages.

## Message Delivery

Delivery Engine owns:

- delivery receipt creation
- read/unread/failed/skipped states
- `agc ready`
- unread batch generation
- long-message file references
- batch delivery through terminal stdin

It must follow `docs/03_MESSAGE_DELIVERY.md`.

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

## MCP Server

Implement MCP tools in V1 alongside `agc`.

The MCP server should be a thin adapter over the same Local API used by `agc`.

Tools:

- `agc_send_message`
- `agc_ready`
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

