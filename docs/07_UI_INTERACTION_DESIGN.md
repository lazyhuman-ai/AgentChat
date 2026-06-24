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
- project participant removal
- subgroup member add/remove controls

This panel is not the primary place for per-message skip. Skip belongs to the per-message delivery detail.

## Management Actions

Project/channel/member management should remain Slack/Discord-like and lightweight:

- project group delete lives in the project rail affordance for that project
- subgroup delete lives on the channel row
- main channel delete is not offered; deleting the parent project group is the correct operation
- project participant removal lives in the members panel
- subgroup member add/remove lives in the members panel while viewing that subgroup
- destructive actions ask for confirmation and explain that history remains in SQLite while future delivery stops
- deleted items leave normal active navigation immediately; historical messages are preserved by the data layer
- adding or removing subgroup members changes future delivery only and does not rewrite old messages
- removing a project participant archives that participant's workspace session, so clicking it should no longer open a live workspace from the active member list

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

Clicking an agent participant opens or focuses the corresponding terminal workspace session:

```text
workspace_session = parent_group_id + participant_id
```

The UI should make it easy to move from a message delivery row to the relevant workspace:

```text
Claude Code    unread, waiting for agc ready    [Open workspace]
```

Workspace view should also provide a restart action for stuck or crashed CLI sessions.

The workspace header should display the stable `WorkspaceSession` id and the currently attached terminal/runtime id. It should not mix in stale snapshot workspace values after restart; runtime errors or provider exit details belong in the separate status/detail line.

Restart rules:

- restart preserves the same participant/workspace identity
- restart opens a fresh terminal process and writes full visible project history as recovery context
- recovery history is shown in the workspace terminal
- recovery does not change message read/unread receipt state

## Agent Directory

The project rail includes a global Agent Directory entry.

Rules:

- Agent Directory contains global contacts only
- adding a preset or Custom CLI agent does not automatically add it to the current project
- adding an agent to a project creates a participant role alias
- only verified agents can be selected for project membership
- a new participant immediately starts its workspace in the background, but the UI stays in the current channel view
- clicking the agent participant opens/focuses its workspace view
- Native Terminal mode is hidden under Advanced in the add/config flow
- Custom CLI env secrets may be saved in plaintext SQLite in V1

## Empty and Error States

Useful states:

- agent has no workspace session yet: show `Start workspace`
- session offline: show `Offline`, keep messages unread
- waiting for ready: show `Waiting for agc ready`
- working: show `Working`, because the workspace has activity but has not called `agc ready`
- attention required: show `Attention required`, because the workspace is not ready and has had no activity for the attention timeout
- failed delivery: show exact failure text and Retry/Skip
- skipped delivery: show persistent history-gap warning

The UI should not claim specific TUI causes such as permission prompt, login, or menu selection unless the provider reports that through a stable API. For V1, attention means only that the agent appears stalled from the channel user's perspective; the user opens the real workspace to inspect the cause.

## Open Source Reference Decision

Use the evaluation in `06_OPEN_SOURCE_BASE_EVALUATION.md`:

- use `sanidhyy/slack-clone` as the closest Slack-like React UI reference
- use `stoatchat/for-web` as Discord-like visual reference only
- use `tailchat` as plugin/noIM concept reference only
- do not directly fork a full enterprise chat product for V1 without explicit user approval
