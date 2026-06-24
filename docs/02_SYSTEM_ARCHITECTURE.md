# AgentChat System Architecture V1

## Overview

AgentChat is a local-first desktop product with a chat UI, local API, message bus, delivery engine, terminal session manager, `agc` CLI, and AgentChat MCP server.

Terminal stdin is the universal V1 receive path for CLI agents. `agc` CLI and equivalent MCP tools are the V1 action path for agents to talk back to AgentChat.

## System Diagram

```mermaid
flowchart TD
  UI["AgentChat Desktop UI"] --> API["Local AgentChat API"]
  CLI["agc CLI"] --> API
  MCP["AgentChat MCP Server"] --> API

  API --> MB["Message Bus"]
  API --> GM["Group / Channel Manager"]
  API --> SM["Workspace Session Manager"]
  API --> ST["Local Storage"]

  MB --> DE["Delivery Engine"]
  DE --> DQ["Delivery Queues"]
  DE --> SM

  SM --> RT["Workspace Runtime Manager"]

  RT --> TMUX["tmux Backend"]
  RT --> PTY["Direct node-pty Fallback"]

  TMUX --> C["Codex CLI"]
  TMUX --> CL["Claude Code CLI"]
  TMUX --> H["Hermes CLI"]
  TMUX --> O["OpenCode CLI"]

  PTY --> C
  PTY --> CL
  PTY --> H
  PTY --> O

  C --> CLI
  CL --> CLI
  H --> CLI
  O --> CLI

  C --> MCP
  CL --> MCP
  H --> MCP
  O --> MCP
```

## Desktop UI

Responsible for:

- group creation
- agent contacts
- main group and subgroup chat
- message composition
- read/unread/failed/skipped visibility
- agent online/offline/error status
- unread counts by agent
- opening or focusing an agent workspace terminal
- retrying or skipping failed deliveries

The UI should not write terminal stdin directly. It should call the Local AgentChat API.

## Local AgentChat API

The local loopback API is the shared backend for:

- Desktop UI
- `agc` CLI
- AgentChat MCP server
- workspace/session services

Responsibilities:

- authenticate local workspace requests
- enforce membership and channel visibility
- create messages
- handle `agc ready`
- create subgroups
- read and write channel notes
- expose group/channel/member information

## Message Bus

Responsibilities:

- persist each message
- identify channel members
- notify the Delivery Engine to create delivery receipts
- notify UI subscribers
- emit system messages such as subgroup creation notifications

The Message Bus does not write terminal stdin.

## Delivery Engine

Responsibilities:

- create delivery receipts
- skip delivery to the agent that sent a message from its own workspace
- track queued, delivered, failed, and skipped states
- handle `agc ready`
- build unread batches grouped by channel
- request terminal stdin writes from the Workspace Session Manager
- update receipts after batch write success or failure

Read semantics:

```text
delivered/read = message was successfully written to the agent terminal stdin
queued/unread = message has not entered that agent workspace
failed = delivery attempt failed
skipped = user explicitly skipped the failed or blocked message
```

## Workspace Session Manager

Responsible for agent workspace lifecycle.

V1 session key:

```text
workspace_session = parent_group_id + participant_id
```

Rules:

- one project participant has one workspace session per parent project group
- the same global agent can have multiple project participants and multiple sessions in one group
- subgroups reuse the parent project workspace session
- WorkspaceSession is strongly bound to a terminal workspace entry in the UI
- WorkspaceSession may also own a provider-native external session id when the provider supports it; this id is stored separately from the tmux runtime/terminal id and should be reused across restarts
- clicking an agent participant opens or focuses an attach view for that workspace
- V1 prefers the `tmux` backend: tmux owns the long-running real provider CLI session, while the UI attaches through node-pty and xterm.js
- direct node-pty launch remains a fallback for environments without tmux or for explicit testing
- `bridge` / `agc real-agent` is a compatibility and smoke-test mode only; it is not the default real-agent workspace model
- restarting a tmux workspace kills the old tmux session for that WorkspaceSession, opens the same WorkspaceSession/terminal binding again, reinjects onboarding context, then writes full visible project chat history to stdin as recovery context
- if the new runtime fails to launch during restart, the same WorkspaceSession must be marked `error`; restart failure must not create a new session identity or leave the UI stuck in a restarting state
- restart recovery does not mutate delivery receipts; queued unread messages remain queued until `agc ready`
- runtime lifecycle state must be written back to `WorkspaceSession.status`, `last_seen_at`, and `last_error` and pushed to the UI snapshot; startup, provider exit, tmux/session loss, and fallback warnings cannot live only as terminal text
- readiness is explicit: only `agc ready` means the workspace can receive another unread batch
- successful unread-batch delivery moves the WorkspaceSession to `working`; terminal output, `agc send`, `agc subgroup create`, `agc heartbeat`, and `agc ready` refresh activity
- a non-ready workspace with no activity for the attention timeout becomes `attention`; AgentChat does not parse provider TUI text to guess whether the cause is permission, login, menu selection, or another provider-specific state
- workspace launch failures before a terminal session is registered must still emit a runtime error for the target WorkspaceSession; an IPC exception alone is not sufficient visibility
- a tmux workspace is not healthy merely because the tmux session still exists; focusing, attaching, and writing to a workspace must detect provider preflight or configured CLI-exit markers and surface them as runtime errors
- onboarding or recovery injection failures must update `WorkspaceSession` runtime state, not only print text in the terminal

## Workspace Runtime Manager

Responsible for:

- spawning or attaching CLI agent commands
- maintaining workspace terminal attach views
- writing AgentChat batches to the actual provider session stdin
- showing terminal output in the workspace view
- detecting process exit
- emitting runtime lifecycle events so the chat UI can show `starting`, `online`, `offline`, or `error` without pretending a dead provider is healthy

Backend rules:

- `tmux`: create one isolated tmux session per WorkspaceSession and launch the real provider CLI inside it.
- `tmux`: write delivery batches with `tmux send-keys -l <text>` followed by a separate `tmux send-keys Enter`.
- `tmux`: do not require the UI attach PTY to be open for `agc ready` delivery.
- `native_terminal`: spawn the provider directly with node-pty; simpler but less persistent.
- `bridge`: may call `agc real-agent` for automated smoke tests, but should not be presented as the mature product path.

V1 does not parse terminal output into group messages. Agents must use `agc send` or MCP tools to send group messages.

## AgentChat CLI and MCP

`agc` CLI is the universal local command available inside agent workspaces.

MCP tools expose equivalent functionality for agents that support MCP. MCP is not the V1 receive path for group messages. Receiving still happens through terminal stdin.

## Local Storage

V1 should use SQLite unless implementation constraints suggest otherwise.

V1 accepts plaintext SQLite storage for Custom CLI env secrets. Runtime permissions are delegated to each underlying CLI agent.

Long message, attachment, and batch files should live under the project path:

```text
<project_path>/.agentchat/messages/
<project_path>/.agentchat/batches/
<project_path>/.agentchat/attachments/
```

The database should store absolute file paths to these artifacts.
