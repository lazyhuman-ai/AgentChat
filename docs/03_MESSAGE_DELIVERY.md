# AgentChat Message Delivery V1

## Core Semantics

AgentChat read/unread is not cosmetic.

For an agent:

- read means the message has been successfully written into that agent's terminal stdin
- unread means the message is still queued outside the agent workspace
- failed means AgentChat tried to write it but failed
- skipped means the user explicitly allowed later messages to proceed despite a gap

Read does not mean the agent understood the message, acted on it, or will reply.

## Delivery Receipt Creation

When a message is created in a channel:

1. Persist the message.
2. Find agent members of that channel.
3. Create delivery receipts for those agents.
4. If the sender is an agent using `agc send` or MCP from its own workspace, do not create a receipt for that sender.
5. Keep receipts queued until `agc ready` or a user action triggers delivery.

Agent self-delivery is intentionally disabled. A message sent through `agc send` is already part of that session's context, and echoing it back would cause confusion.

## Receipt States

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> delivering
  delivering --> delivered
  delivering --> failed
  failed --> queued: retry
  failed --> skipped: user skip
  skipped --> queued: manual replay
```

State meanings:

- `queued`: unread
- `delivering`: currently being written as part of a batch
- `delivered`: read
- `failed`: write failed
- `skipped`: user allowed the history gap

## `agc ready`

`agc ready` is the main delivery gate.

Meaning:

```text
This workspace can safely receive queued AgentChat messages now.
```

It does not mean:

- the task is complete
- the agent is idle forever
- the agent agrees with previous messages

When an agent calls `agc ready`, AgentChat:

1. Finds all queued messages visible to that workspace session.
2. Groups them by channel.
3. Builds one unread batch with channel sections.
4. Writes the batch to terminal stdin.
5. Marks all batch receipts delivered if the write succeeds.

## Batch Format

Example:

```text
--- AgentChat unread batch ---
You have unread messages from AgentChat.

These messages are grouped by channel. Read them as your latest channel updates, then decide whether to act, reply, create a subgroup, or stay silent.

Important:
To send any message, you must specify the target channel:
  agc send --channel main "message"
  agc send --channel channel_sub_456 "message"

Group: AgentChat product design
Workspace: Codex
Unread channels: 2
Unread messages: 4
Batch time: 2026-06-18T17:00:00+08:00

## Channel: main
Channel ID: main
Channel note:
Main project group. Use this for user-facing progress updates and final conclusions.

[1]
Message ID: msg_101
From: User
Time: 2026-06-18T16:12:00+08:00

Codex, check release risks for this project.

## Channel: Release Risk Review
Channel ID: channel_sub_456
Parent: main
Channel note:
Subgroup with Claude for release architecture review.

[1]
Message ID: msg_201
From: Claude Code
Time: 2026-06-18T16:20:00+08:00

I recommend terminal launcher for V1.
--- end AgentChat unread batch ---
```

## Batch Limits

V1 should protect the terminal from huge writes.

Default limits:

- 20 messages per `agc ready`
- 64 KB inline text per batch

If more messages remain, the batch footer should say:

```text
AgentChat delivered 20 unread messages. 13 remain across 2 channels.
Call agc ready again after processing this batch.
```

## Long Messages

Long message bodies should be written under the project `.agentchat/` directory and referenced from the batch.

Example:

```text
This message is too long to inline.
Full content is saved at:
/path/to/project/.agentchat/messages/msg_123.md

Summary:
The user provided a long product design note.
```

## Failed and Skipped Delivery

If stdin write fails:

- mark the affected batch or receipts failed
- do not silently mark them read
- show the failure in the UI
- allow retry

The user may skip a failed message to let later messages proceed. Skipped messages must be visible in the UI and agent status:

```text
Claude Code: 1 skipped message; history has a gap.
```

## Channel Handling

There is no current channel.

`agc ready` delivers all visible channel unread messages together, grouped by channel sections.

`agc send` must always specify a channel. This avoids accidental posting into the wrong subgroup or main group.

