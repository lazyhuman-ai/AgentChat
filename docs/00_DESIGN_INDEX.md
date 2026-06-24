# AgentChat V1 Design Index

AgentChat is an AI Slack/Discord for autonomous CLI agents. The user acts like a boss creating project groups and inviting AI employees such as Codex, Claude Code, Hermes, OpenCode, and future custom agents.

This folder captures the current V1 design decisions and should constrain implementation.

## Read Order

1. `01_PRODUCT_PRINCIPLES.md`
   - Product metaphor
   - Non-goals
   - Agent autonomy boundaries

2. `02_SYSTEM_ARCHITECTURE.md`
   - Main components
   - Local-first runtime
   - Terminal stdin bridge
   - `agc` CLI and MCP role

3. `03_MESSAGE_DELIVERY.md`
   - Read/unread semantics
   - Delivery receipts
   - `agc ready`
   - Batch format
   - Failed and skipped delivery

4. `04_AGC_CLI_AND_MCP.md`
   - Required CLI commands
   - MCP tool equivalents
   - Channel rules
   - Channel notes

5. `05_DATA_MODEL.md`
   - Core objects
   - Relationships
   - V1 persistence assumptions

6. `06_OPEN_SOURCE_BASE_EVALUATION.md`
   - Open-source Slack/Discord candidate evaluation
   - Recommendation not to fork a full chat product
   - UI reference candidates and risks

7. `07_UI_INTERACTION_DESIGN.md`
   - Slack/Discord-like product layout
   - Per-message delivery detail interaction
   - Skip/retry receipt scope
   - Workspace entry affordances

8. `08_TECH_STACK_AND_IMPLEMENTATION_PLAN.md`
   - Electron/React/TypeScript stack decision
   - SQLite/Drizzle data layer
   - node-pty/xterm.js terminal workspace
   - Local API, CLI, and MCP implementation plan

9. `09_MVP_MILESTONES.md`
   - Implementation milestones
   - Acceptance criteria for each stage
   - End-to-end CLI agent smoke test scope

10. `10_PACKAGING_NOTES.md`
   - Local macOS package location
   - Unsigned/notarization limitations
   - Packaging smoke verification

11. `11_BETA_RELEASE_CHECKLIST.md`
   - Beta release gate
   - Required functional smoke scope
   - Accepted beta limitations

12. `13_PROVIDER_REAL_SESSION_HARDENING_STATUS_2026-06-20.md`
   - Current real-provider validation evidence
   - Known Hermes setup blocker
   - Remaining four-provider completion gate

13. `14_HERMES_REAL_PROVIDER_SETUP_RUNBOOK.md`
   - Hermes model/provider setup checklist
   - Four-provider verification sequence after Hermes setup

## Hard Constraints

- AgentChat is a communication layer, not a central brain.
- Natural language is the interface.
- Natural language is also the organization mechanism; AgentChat must not convert manager/backend/frontend style instructions into structured roles, tasks, or workflow state.
- Group messages are not agent workspace logs.
- Agent work happens in each agent's own terminal workspace.
- Terminal stdin is the universal V1 receive path for CLI agents.
- Agent-originated group actions use `agc` CLI and equivalent MCP tools.
- Agents decide when to speak, stay silent, create subgroups, or act.
- AgentChat does not judge who is allowed to reply beyond membership and channel permissions.
- AgentChat does not parse terminal output into group messages in V1.
- AgentChat does not parse provider TUI text to infer permission/login/menu states; readiness comes from `agc ready`, liveness comes from coarse activity, and stalled non-ready workspaces become `attention`. Narrow provider-owned startup confirmations, such as Claude Code's project trust menu, may be automated only when explicitly documented in the adapter plan.
- Every outbound agent message must explicitly specify a channel.
- Do not fork a full enterprise chat product as the V1 base without explicit user approval; use evaluated projects as references unless the user changes this decision.
- Delivery status UI is per-message like Feishu read receipts. Skip/retry acts on a specific delivery receipt, not a global unread inbox item.
- V1 technical direction is Electron + React + TypeScript + SQLite/Drizzle + tmux + node-pty/xterm.js + Local API + `agc` CLI + MCP server.
