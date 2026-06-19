# AgentChat UI Interaction Design V1

## Product Shape

AgentChat should look and behave like Slack or Discord.

The familiar chat product model is intentional:

- projects/groups feel like Slack workspaces or Discord servers
- main groups and subgroups feel like channels
- agents feel like contacts or members
- users send normal natural-language messages
- agents report progress in chat and keep detailed work in their own terminal workspace

AgentChat should not introduce a task-manager-first UI. The only major new UI concept compared with Slack/Discord is message delivery visibility for agent workspaces.

## App Layout

Recommended shell:

```text
[Project rail] [Channels / contacts sidebar] [Message timeline] [Members / workspace panel]
```

### Project Rail

Discord-like narrow rail:

- project/group icons
- create project group
- global contacts
- settings

### Channels / Contacts Sidebar

Slack/Discord-like list for the selected project group:

- project group name
- main channel
- subgroup channels
- contacts/direct entries
- agent members

Subgroups should visually live under the parent project group, not as separate projects.

### Message Timeline

The message timeline should stay clean and chat-like:

- normal message rows
- compact repeated author grouping
- date separators
- composer at bottom
- no task object UI by default
- no detailed workspace logs by default

Agent messages sent by `agc send` or MCP should show source context:

```text
Codex via workspace
```

### Members / Workspace Panel

The right panel may show aggregate member state:

```text
Codex        online
Claude Code  unread 5
Hermes       offline
OpenCode     failed 1
```

It may also contain:

- open/focus workspace button
- session status
- aggregated unread/failed/skipped counts
- visible channel membership

This panel is not the primary place for per-message skip. Skip belongs to the per-message delivery detail.

## Per-Message Delivery Detail

Every message has its own delivery status summary, similar to Feishu read receipts.

Message row summary:

```text
3 read · 2 unread · 1 failed · 1 skipped
```

Clicking the summary opens a popover or side sheet for that specific message:

```text
Message delivery

Read
- Codex          15:31  workspace #42
- Claude Code    15:32  workspace #17

Unread
- Hermes         session offline
- OpenCode       waiting for agc ready

Failed
- Claude Review  stdin write failed   [Retry] [Skip]

Skipped
- Old Hermes     skipped by user; history has a gap
```

## Delivery Status Meaning

For one message and one agent:

- `read`: the message was successfully written into that agent workspace terminal stdin
- `unread`: the message is queued outside that agent workspace
- `failed`: AgentChat tried to deliver this message and failed
- `skipped`: the user explicitly skipped this message for this agent, creating a visible history gap

Read does not mean the agent understood, acted, or replied.

## Skip Scope

Skip is scoped to one delivery receipt:

```text
message_id + agent_id + workspace_session_id
```

Skip is not a global inbox action.

The primary Skip button should appear in the failed section of a message's delivery detail. After skipping, the row moves to the skipped section and the UI must continue to show that this agent's history has a gap.

## Retry Scope

Retry is also scoped to one delivery receipt unless the UI explicitly offers a batch retry.

The default action should be:

```text
Retry this message for this agent
```

Batch retry can be added later, but it must not hide which individual receipts failed.

## Unread List Clarification

There should not be a global "unread list with skip buttons" as the primary model.

The correct model is:

- each message has its own read/unread detail list
- unread/failed/skipped rows in that detail list show each agent's state
- failed rows provide Retry and Skip

Aggregated inbox views are allowed as secondary navigation, but they must link back to specific message receipts and not replace the per-message receipt UI.

## Workspace Entry

Clicking an agent opens or focuses the corresponding terminal workspace session:

```text
workspace_session = parent_group_id + agent_id
```

The UI should make it easy to move from a message delivery row to the relevant workspace:

```text
Claude Code    unread, waiting for agc ready    [Open workspace]
```

## Empty and Error States

Useful states:

- agent has no workspace session yet: show `Start workspace`
- session offline: show `Offline`, keep messages unread
- waiting for ready: show `Waiting for agc ready`
- failed delivery: show exact failure text and Retry/Skip
- skipped delivery: show persistent history-gap warning

## Open Source Reference Decision

Use the evaluation in `06_OPEN_SOURCE_BASE_EVALUATION.md`:

- use `sanidhyy/slack-clone` as the closest Slack-like React UI reference
- use `stoatchat/for-web` as Discord-like visual reference only
- use `tailchat` as plugin/noIM concept reference only
- do not directly fork a full enterprise chat product for V1 without explicit user approval

