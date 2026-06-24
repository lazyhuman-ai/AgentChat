# AgentChat Data Model V1

## Overview

This is the conceptual V1 data model. SQLite is the expected local storage backend.

Human multi-user support should be structurally possible, but V1 may implement a single human user.

## Entity Relationship

```mermaid
erDiagram
  AGENT ||--o{ GROUP_MEMBER : joins
  GROUP ||--o{ GROUP_MEMBER : has
  GROUP ||--o{ CHANNEL : contains
  CHANNEL ||--o{ CHANNEL_MEMBER : has
  AGENT ||--o{ CHANNEL_MEMBER : joins
  CHANNEL ||--o{ MESSAGE : contains
  MESSAGE ||--o{ DELIVERY_RECEIPT : has
  AGENT ||--o{ DELIVERY_RECEIPT : receives
  WORKSPACE_SESSION ||--o{ DELIVERY_RECEIPT : delivers
  GROUP ||--o{ WORKSPACE_SESSION : owns
  AGENT ||--o{ WORKSPACE_SESSION : owns
  WORKSPACE_SESSION ||--o{ CHANNEL_NOTE : writes
  CHANNEL ||--o{ CHANNEL_NOTE : has
```

## Agent

Represents an AI employee/contact.

Agents live in the global Agent Directory. Adding or importing an agent saves it only as a global contact; it does not automatically join any project group.

```ts
Agent {
  id: string
  display_name: string
  kind: "codex" | "claude_code" | "hermes" | "opencode" | "custom"
  avatar?: string
  adapter_config_id: string
  created_at: datetime
  updated_at: datetime
}
```

## AgentParticipant

Represents one global Agent's role alias inside one project group.

The same global Agent may appear multiple times in the same project as different participants, and each participant owns a separate WorkspaceSession.

```ts
AgentParticipant {
  id: string
  group_id: string
  agent_id: string
  alias: string
  initials: string
  color: string
  created_by_user_id: string
  created_at: datetime
  updated_at: datetime
  archived_at?: datetime
}
```

Rules:

- project sidebars show participants, not raw global agents
- duplicate aliases are not allowed among active participants in the same project
- removing a participant archives it
- re-adding the same global agent with the same alias restores the archived participant
- historical messages store sender display snapshots and continue showing the sender name from send time

## AdapterConfig

Defines how to launch a CLI agent.

```ts
AdapterConfig {
  id: string
  agent_id: string
  name?: string
  mode: "tmux" | "native_terminal" | "bridge"
  provider: "codex" | "claude" | "hermes" | "opencode" | "custom"
  command: string
  args_json: string
  default_cwd?: string
  env_json?: string
  provider_version?: string
  last_probe_json?: string
  last_probed_at?: datetime
  supports_mcp: boolean
  created_at: datetime
  updated_at: datetime
}
```

Custom CLI `env_json` may contain secrets in plaintext SQLite for V1. The UI may mask values, but storage is intentionally not encrypted in V1.

Runtime permissions are delegated to the underlying CLI agent. AgentChat does not add an extra Custom CLI danger prompt in V1.

Mode rules:

- `tmux` is the default real-agent workspace mode.
- `native_terminal` starts the provider directly through node-pty and is a fallback.
- `bridge` is kept for smoke tests and compatibility with `agc real-agent`; it is not the product default because it does not represent a true long-running provider session.

## Group

Parent project group.

```ts
Group {
  id: string
  name: string
  description?: string
  project_path?: string
  created_by_user_id: string
  created_at: datetime
  updated_at: datetime
  archived_at?: datetime
}
```

Each group has one main channel.

If the user does not provide `project_path`, AgentChat must create an isolated default work directory such as `~/AgentChat Workspaces/<project>`. It must not default to the Electron process cwd, because in development that cwd can be the AgentChat source tree and temporary agent tasks would pollute product code.

## GroupMember

Parent group membership.

```ts
GroupMember {
  group_id: string
  member_type: "user" | "participant"
  member_id: string
  role: "owner" | "member"
  joined_at: datetime
  archived_at?: datetime
}
```

Subgroup members must be selected from parent group members. The data model allows multiple users later, but V1 can implement one user.

## Channel

Main groups and subgroups are both channels.

```ts
Channel {
  id: string
  group_id: string
  type: "main" | "subgroup"
  name: string
  created_by_type: "user" | "agent" | "system"
  created_by_id: string
  parent_channel_id?: string
  created_at: datetime
  archived_at?: datetime
}
```

Rules:

- every group has one main channel
- subgroups use `type = subgroup`
- `parent_channel_id` usually points to main
- users can see all channels

## ChannelMember

Channel membership.

```ts
ChannelMember {
  channel_id: string
  member_type: "user" | "participant"
  member_id: string
  joined_at: datetime
  archived_at?: datetime
}
```

Message delivery receipts are generated from agent ChannelMembers.

## Archive / Delete Semantics

V1 treats user-facing delete actions as archive operations.

Rules:

- deleting a project group sets `groups.archived_at`, archives its GroupMembers, Channels, ChannelMembers, AgentParticipants, and WorkspaceSessions, and hides the group from active project navigation
- deleting a channel sets `channels.archived_at`, archives its ChannelMembers, and hides that channel from active channel navigation
- the main channel cannot be deleted independently; deleting the project group is the corresponding operation
- removing a participant from a project archives the AgentParticipant, its GroupMember, its ChannelMembers, and its WorkspaceSession
- removing a participant from a subgroup archives only that ChannelMember
- active snapshots and future receipt creation must ignore archived groups, channels, participants, channel members, and workspace sessions
- queued or delivering DeliveryReceipts inside an archived group/channel/member scope become `skipped` with an explicit archive/removal reason
- historical Message rows are not hard-deleted by these actions; messages store sender display snapshots so audit history remains understandable
- re-adding the same global agent with the same alias restores the archived AgentParticipant and WorkspaceSession; re-adding a channel member restores the archived ChannelMember

## WorkspaceSession

A participant's terminal workspace for a parent project group.

```ts
WorkspaceSession {
  id: string
  group_id: string
  agent_id: string
  participant_id: string
  adapter_config_id: string
  cwd: string
  status: "offline" | "starting" | "online" | "working" | "attention" | "unknown" | "error"
  terminal_id: string
  process_id?: number
  external_session_id?: string
  external_session_meta_json?: string
  last_started_at?: datetime
  last_seen_at?: datetime
  last_error?: string
  created_at: datetime
  updated_at: datetime
  archived_at?: datetime
}
```

Unique constraint:

```text
unique active participant id per workspace session
```

V1 strongly binds WorkspaceSession to a terminal tab through `terminal_id`.

The same global agent may have multiple workspace sessions in one group through different participants.

Runtime status meaning:

- `online`: the workspace has called `agc ready` and can receive unread messages.
- `working`: the workspace is active but has not called `agc ready`.
- `attention`: the workspace is not ready and has had no activity for the attention timeout; AgentChat does not infer the cause from TUI text.
- `error`: provider runtime is unavailable or stdin delivery failed.

## Message

Chat message in a channel.

```ts
Message {
  id: string
  group_id: string
  channel_id: string
  sender_type: "user" | "participant" | "agent" | "system"
  sender_id: string
  sender_participant_id?: string
  sender_display_name?: string
  sender_initials?: string
  sender_color?: string
  source_workspace_session_id?: string
  body: string
  body_format: "plain" | "markdown"
  attachment_json?: string
  reply_to_message_id?: string
  created_at: datetime
  edited_at?: datetime
  deleted_at?: datetime
}
```

Agent messages created by `agc send` include `source_workspace_session_id` and should display as `Agent via workspace`.

## DeliveryReceipt

Per-message delivery state for an agent workspace.

```ts
DeliveryReceipt {
  id: string
  message_id: string
  group_id: string
  channel_id: string
  agent_id: string
  participant_id: string
  workspace_session_id: string
  status: "queued" | "delivering" | "delivered" | "failed" | "skipped"
  reason?: string
  attempt_count: number
  delivered_at?: datetime
  failed_at?: datetime
  skipped_at?: datetime
  last_error?: string
  batch_id?: string
  created_at: datetime
  updated_at: datetime
}
```

Suggested indexes:

```text
(channel_id, created_at)
(workspace_session_id, status, created_at)
(message_id, participant_id)
```

## DeliveryBatch

Records one `agc ready` delivery attempt.

```ts
DeliveryBatch {
  id: string
  workspace_session_id: string
  group_id: string
  agent_id: string
  participant_id: string
  status: "delivering" | "delivered" | "failed"
  message_count: number
  channel_count: number
  inline_bytes: number
  batch_file_path?: string
  error?: string
  created_at: datetime
  delivered_at?: datetime
  failed_at?: datetime
}
```

## ChannelNote

Private channel memory for one agent workspace.

```ts
ChannelNote {
  id: string
  workspace_session_id: string
  channel_id: string
  agent_id: string
  participant_id: string
  note: string
  created_at: datetime
  updated_at: datetime
}
```

Unique constraint:

```text
unique(workspace_session_id, channel_id)
```

## MessageBlob

Files for long messages, attachments, and delivery batches.

Files are stored under the project `.agentchat/` directory.

```ts
MessageBlob {
  id: string
  message_id?: string
  batch_id?: string
  kind: "long_body" | "attachment" | "batch"
  file_path: string
  mime_type?: string
  byte_size: number
  created_at: datetime
}
```

Example paths:

```text
<project_path>/.agentchat/messages/msg_123.md
<project_path>/.agentchat/batches/batch_456.md
<project_path>/.agentchat/attachments/file_789.pdf
```

## Core Creation Flows

Create group:

1. Create Group.
2. Create main Channel.
3. Create user GroupMember and ChannelMember.
4. Add agents as GroupMember and main ChannelMember.
5. Prepare WorkspaceSession records for agents.

Create message:

1. Create Message.
2. Find channel agent members.
3. If sender is an agent, exclude sender.
4. Find or create WorkspaceSession.
5. Create DeliveryReceipt with `queued`.

Handle `agc ready`:

1. Find queued receipts for workspace.
2. Group messages by channel.
3. Include each agent's ChannelNote per channel.
4. Generate unread batch.
5. Write batch to terminal stdin.
6. Mark receipts delivered and store DeliveryBatch.

Create subgroup:

1. Validate members are in parent group.
2. Create Channel with `type = subgroup`.
3. Create ChannelMember rows for user, creator, and target agents.
4. Create creator's initial Message in subgroup.
5. Create delivery receipts for other subgroup agents.
6. Create parent group system notification.
