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

  SM --> PTY["Terminal / PTY Manager"]

  PTY --> C["Codex CLI"]
  PTY --> CL["Claude Code CLI"]
  PTY --> H["Hermes CLI"]
  PTY --> O["OpenCode CLI"]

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
workspace_session = parent_group_id + agent_id
```

Rules:

- one agent has one workspace session per parent project group
- subgroups reuse the parent project workspace session
- WorkspaceSession is strongly bound to a terminal tab
- clicking an agent opens or focuses this terminal tab
- restarting a session reinjects onboarding context and keeps queued unread messages

## Terminal / PTY Manager

Responsible for:

- spawning CLI agent commands
- maintaining terminal tabs
- writing to stdin
- showing terminal output in the workspace view
- detecting process exit

V1 does not parse terminal output into group messages. Agents must use `agc send` or MCP tools to send group messages.

## AgentChat CLI and MCP

`agc` CLI is the universal local command available inside agent workspaces.

MCP tools expose equivalent functionality for agents that support MCP. MCP is not the V1 receive path for group messages. Receiving still happens through terminal stdin.

## Local Storage

V1 should use SQLite unless implementation constraints suggest otherwise.

Long message, attachment, and batch files should live under the project path:

```text
<project_path>/.agentchat/messages/
<project_path>/.agentchat/batches/
<project_path>/.agentchat/attachments/
```

The database should store absolute file paths to these artifacts.

