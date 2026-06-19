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

## AdapterConfig

Defines how to launch a CLI agent.

```ts
AdapterConfig {
  id: string
  agent_id: string
  command: string
  args_json: string
  default_cwd?: string
  env_json?: string
  supports_mcp: boolean
  created_at: datetime
  updated_at: datetime
}
```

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

## GroupMember

Parent group membership.

```ts
GroupMember {
  group_id: string
  member_type: "user" | "agent"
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
  member_type: "user" | "agent"
  member_id: string
  joined_at: datetime
  archived_at?: datetime
}
```

Message delivery receipts are generated from agent ChannelMembers.

## WorkspaceSession

An agent's terminal workspace for a parent project group.

```ts
WorkspaceSession {
  id: string
  group_id: string
  agent_id: string
  adapter_config_id: string
  cwd: string
  status: "offline" | "starting" | "online" | "unknown" | "error"
  terminal_id: string
  process_id?: number
  last_started_at?: datetime
  last_seen_at?: datetime
  last_error?: string
  created_at: datetime
  updated_at: datetime
}
```

Unique constraint:

```text
unique(group_id, agent_id)
```

V1 strongly binds WorkspaceSession to a terminal tab through `terminal_id`.

## Message

Chat message in a channel.

```ts
Message {
  id: string
  group_id: string
  channel_id: string
  sender_type: "user" | "agent" | "system"
  sender_id: string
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
(message_id, agent_id)
```

## DeliveryBatch

Records one `agc ready` delivery attempt.

```ts
DeliveryBatch {
  id: string
  workspace_session_id: string
  group_id: string
  agent_id: string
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

