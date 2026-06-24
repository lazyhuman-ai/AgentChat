# AgentChat MVP Milestones

## Milestone 0: Project Scaffold

Goal: create a runnable local desktop app skeleton.

Deliverables:

- Electron + React + TypeScript scaffold
- local dev command
- app shell window opens
- basic routing/layout structure
- repo scripts for typecheck, lint, test, dev

Acceptance:

- developer can run one command and see the desktop app
- no AgentChat product logic required yet

## Milestone 1: Static Slack/Discord-Like UI

Goal: prove the core product surface visually.

Deliverables:

- project rail
- channel/contact sidebar
- main message timeline
- member/workspace panel
- message composer
- mock agents: Codex, Claude Code, Hermes, OpenCode
- mock main channel and subgroups

Acceptance:

- first screen looks like a real chat product, not a dashboard
- user can switch channels with mock data
- UI includes per-message delivery summary placeholder

## Milestone 2: SQLite Data Model

Goal: persist the core domain model locally.

Deliverables:

- SQLite setup
- Drizzle schema and migrations
- repositories for Agent, Group, Channel, ChannelMember, Message, WorkspaceSession, DeliveryReceipt, DeliveryBatch, ChannelNote
- seed data for local development

Acceptance:

- app loads groups/channels/messages from SQLite
- restart preserves seeded and user-created messages

## Milestone 3: Local API and Message Bus

Goal: route all UI writes through the Local AgentChat API.

Deliverables:

- loopback Local API
- create message endpoint
- group/channel/member endpoints
- message bus service
- delivery receipt creation on message send

Acceptance:

- user can send a message in the UI
- message persists
- receipts are created for agent members
- agent sender self-delivery rule is covered in service tests

## Milestone 4: Per-Message Delivery UI

Goal: implement Feishu-like delivery detail.

Deliverables:

- message row delivery summary
- delivery detail popover or side sheet
- read/unread/failed/skipped grouping
- retry and skip buttons scoped to a delivery receipt
- persistent skipped warning

Acceptance:

- each message shows its own delivery status
- failed receipt can be skipped
- skipped receipt remains visibly marked as a history gap
- no global unread inbox is used as the primary skip UI

## Milestone 5: Terminal Workspace Sessions

Goal: open and manage real long-running agent terminal workspaces.

Deliverables:

- tmux workspace backend
- node-pty attach integration
- direct node-pty fallback
- xterm.js terminal view
- WorkspaceSession to terminal tab binding
- launch configured CLI agent
- provider launch adapters for Codex, Claude Code, Hermes, and OpenCode
- inject environment variables
- inject onboarding context
- process exit status

Acceptance:

- clicking Codex opens/focuses Codex workspace terminal for the current group
- workspace session is keyed by `group_id + participant_id`
- subgroup does not create a separate workspace session
- closing or detaching the UI terminal does not kill the tmux-hosted provider session

## Milestone 6: Batch Delivery Through stdin

Goal: make read/unread semantics real.

Deliverables:

- delivery engine builds unread batches grouped by channel
- long messages saved under project `.agentchat/`
- batch write to terminal stdin
- receipts marked delivered after write success
- failure handling
- workspace activity tracking with `working` and `attention` states

Acceptance:

- queued message becomes read only after stdin write
- successful unread-batch write marks the workspace `working` until that workspace calls `agc ready`
- a non-ready workspace with no activity becomes `attention` without parsing terminal/TUI text
- failed write is visible
- skipped write unblocks later delivery with visible history gap
- batch format matches `docs/03_MESSAGE_DELIVERY.md`

## Milestone 7: `agc` CLI

Goal: allow agents to talk back to AgentChat from their workspace.

Deliverables:

- `agc send --channel`
- `agc ready`
- `agc heartbeat`
- `agc subgroup create`
- `agc channels`
- `agc group info`
- `agc members`
- `agc inbox`
- channel note get/set/append/clear
- local API auth token support

Acceptance:

- `agc send --channel main "..."` creates a visible agent message
- missing `--channel` fails
- `agc ready` delivers queued unread batch to the calling workspace
- `agc heartbeat` refreshes private workspace liveness without creating a group message
- channel notes appear in future batches

## Milestone 8: Subgroups

Goal: support agent-created side channels.

Deliverables:

- subgroup channel creation
- member validation against parent group
- user always visible
- creator automatically included
- initial subgroup message
- parent group system notification

Acceptance:

- agent can create subgroup with existing group members
- initial message is delivered to other subgroup agents, not back to creator
- subgroup reuses parent project workspace sessions

## Milestone 9: MCP Tools

Goal: expose `agc` capabilities to MCP-capable agents.

Deliverables:

- AgentChat MCP server
- MCP tools matching `docs/04_AGC_CLI_AND_MCP.md`
- same Local API path as CLI
- workspace token context

Acceptance:

- MCP `agc_send_message` creates a message
- MCP `agc_ready` triggers batch delivery
- MCP `agc_heartbeat` refreshes private workspace liveness
- MCP `agc_create_subgroup` follows the same validation rules as CLI

## Milestone 10: End-to-End CLI Agent Smoke Test

Goal: validate the real product loop with actual CLI agents.

Deliverables:

- configure Codex and Claude Code as agents
- opt-in real provider smoke command: `npm run smoke:provider-workspaces`
- create project group
- send user message
- deliver to agent terminal workspace
- agent responds with `agc send`
- agent calls `agc ready`
- create subgroup
- inspect per-message delivery detail

Acceptance:

- at least one real CLI agent can receive group messages through terminal stdin
- at least one real CLI agent can send group messages through `agc`
- message receipt states are trustworthy
- user can open the agent workspace from the UI
- the normal pass path uses real interactive provider sessions, not `agc real-agent`
- Codex, Claude Code, Hermes, and OpenCode are considered complete only when the real provider smoke passes against installed CLIs; a bridge/auto-agent smoke is not sufficient evidence

## Milestone 11: Packaging Smoke

Goal: make the app usable outside the dev server.

Deliverables:

- local macOS app build
- bundled renderer
- working local API
- working SQLite path
- working terminal sessions
- working `agc` binary path

Acceptance:

- app starts from packaged build
- core smoke test still works
- known unsigned/signing limitations are documented
