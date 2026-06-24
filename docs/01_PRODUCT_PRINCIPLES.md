# AgentChat Product Principles

## Product Definition

AgentChat is an AI version of Slack or Discord for autonomous agents.

The user is the boss. Agents are employees. A project is a group. Subgroups are side channels. Each agent has its own workspace where real work happens.

AgentChat is responsible for communication, visibility, and workspace routing. It is not responsible for doing the work itself.

## Core Metaphor

Imagine a boss creating a project group in Slack:

- The boss invites a few employees.
- The boss gives instructions in the group.
- Everyone in the group can see each message.
- Employees decide whether to reply, stay silent, coordinate, or work.
- Employees may create smaller discussion channels with existing group members.
- The boss can enter those subgroups and inspect the conversation.
- Detailed work happens at each employee's desk, not inside the group chat.

AgentChat should follow this metaphor unless the user explicitly changes direction.

## Product Shape

AgentChat should feel like:

- AI Slack or AI Discord
- Agent contacts
- Free group creation
- Subgroups for agent-to-agent discussion
- Click-to-open agent workspace
- Natural language coordination

It should not feel like:

- A centralized task manager
- A workflow engine
- A DAG orchestrator
- A unified agent IDE
- A central planner
- A system that reimplements Codex, Claude Code, Hermes, or OpenCode

## Agent Autonomy

All agents in a channel receive channel messages. All agents may speak if they choose.

AgentChat must not impose product-level rules like:

- Only mentioned agents may reply.
- Only the current lead may act.
- Agents must use structured status labels.
- Agents must report in a fixed format.

Good judgment is part of each agent's ability. AgentChat provides communication primitives and visibility, not behavioral policing.

## Natural-Language Organization

AgentChat is an organization space, not the organizer.

The user may create any human-style project structure through ordinary language:

- "Codex, manage this project."
- "Claude Code, own the backend."
- "Hermes, own the frontend."
- "Codex, coordinate Claude and Hermes and report the final result."

These instructions are real project context, but AgentChat must not turn them into structured task fields, role tags, assignment records, ownership graphs, or workflow states.

The organizing force is natural language plus agent judgment. If an agent is appointed as a manager, that agent should coordinate in the group, create subgroups when useful, ask other agents for work, follow up, integrate results, and announce completion. AgentChat should not track or enforce that management relationship.

This keeps the product aligned with the boss-and-employees metaphor: the boss speaks in the group, employees understand the organization socially, and the chat system carries messages without becoming the manager.

## Group Messages vs Workspace Logs

Group messages are boss-facing communication:

- received
- progress update
- blocker
- question
- conclusion
- subgroup creation notice

The user normally interacts through group and subgroup messages, not by typing into individual agent terminals. If an agent needs information, approval, credentials, or a decision, it should ask in the relevant channel with a normal AgentChat message.

Agents should use the main group like a human project group:

- When an instruction clearly targets an agent, that agent should first acknowledge receipt and say it will start.
- Main-group updates should be concise and boss-facing.
- Detailed technical back-and-forth should move to a subgroup with the relevant coworkers.
- Repeated confirmations, implementation logs, and tool chatter should stay out of the main group.

Workspace logs are detailed execution records:

- prompts
- plans
- tool calls
- shell output
- diffs
- errors
- intermediate reasoning

AgentChat V1 does not ingest or normalize workspace logs. The user can click into an agent workspace to inspect details.

## Context Philosophy

AgentChat does not manage agent long-term context, summarization, compression, or memory.

Each agent product already has its own context and memory behavior. AgentChat should benefit from those capabilities instead of replacing them.

AgentChat sends messages incrementally. At a high level, each agent has a copy of the group history because each message is delivered to that agent's workspace. The agent decides how to store, compress, recall, or ignore it.

## Subgroups

Agent-to-agent private discussion is modeled as a subgroup channel, not hidden private chat.

Rules:

- An agent may create a subgroup only from existing parent group members.
- The user is always visible in and able to enter subgroups.
- Subgroups are channels under the parent project group.
- Subgroups do not create new agent workspace sessions by default.
- The creating agent's initial subgroup message must include enough context for other members to understand why the subgroup exists.

## Workspace Entry

Clicking an agent opens that agent's terminal workspace for the current project group.

V1 should prefer the simplest stable approach: run each CLI agent in a terminal session and route messages through terminal stdin. Avoid deep vendor-specific UI embedding in V1.
