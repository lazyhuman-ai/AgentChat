# Open Source Base Evaluation

Date: 2026-06-18

This document records the first pass evaluation of open-source Slack/Discord-like products as possible AgentChat UI or product foundations.

## Evaluation Goal

AgentChat should look and feel like Slack or Discord while preserving the V1 architecture:

- local-first desktop product
- terminal workspace per agent
- terminal stdin delivery
- `agc` CLI and MCP tools
- message-level delivery receipts
- no central task planner
- no cloud-first team-chat backend

The key question is not "which open-source chat product is most complete." The key question is:

> Which candidate minimizes product/UI work without forcing AgentChat into the wrong backend, license, deployment, or architecture?

## Candidates Tested

The candidates were cloned into `.eval-upstreams/`, which is intentionally ignored by git.

| Candidate | Repository | License | Result |
| --- | --- | --- | --- |
| Slack Clone | `https://github.com/sanidhyy/slack-clone` | MIT | Best lightweight UI reference, but Convex/cloud data layer must be replaced |
| Tailchat | `https://github.com/msgbyte/tailchat` | Apache-2.0 | Useful reference for plugin/noIM ideas, too heavy as AgentChat V1 base |
| Stoat for Web | `https://github.com/stoatchat/for-web` | AGPL-3.0 | Good Discord-like reference, not suitable as direct base because of AGPL and setup complexity |

## Candidate 1: sanidhyy/slack-clone

### What Was Tested

- Cloned with shallow git clone.
- Inspected package metadata, README, license, and source layout.
- Ran dependency install.
- Started the dev server.
- Opened `http://localhost:3000` in browser and captured the rendered state.

### Evidence

- Commit checked: `1b2c863`
- Last commit: `2026-05-18 04:11:13 +0000 docs: update dependencies and folder structure in README`
- License: MIT
- Package: Next.js 15 app
- Install command:

```bash
npm install --legacy-peer-deps --no-audit --no-fund
```

Plain `npm install` failed because React 19 conflicted with `@convex-dev/auth` peer dependency. `--legacy-peer-deps` succeeded after about 5 minutes and installed 575 packages.

Dev command:

```bash
npm run dev
```

The Next dev server started successfully at `http://localhost:3000`, but the rendered app showed a framework error overlay:

```text
Missing environment variable `NEXT_PUBLIC_CONVEX_URL`
```

This confirms that the app is tightly coupled to Convex configuration before its UI can be used.

### Fit for AgentChat

Strengths:

- Closest lightweight Slack-like UI shape among tested candidates.
- Next + React + TypeScript + Tailwind/shadcn/Radix stack is familiar and easy to modify.
- Contains useful UI components for workspaces, channels, sidebars, messages, reactions, thread panels, editor, and popovers.
- MIT license is permissive.
- Codebase is small enough to read and selectively copy ideas from.

Weaknesses:

- Data layer is Convex-first, not local SQLite.
- Auth flow is cloud/service oriented and blocks rendering without env setup.
- It is a tutorial/demo-style product, not a mature chat core.
- Message components import Convex generated types and API hooks, so direct reuse requires decoupling.
- Install needed peer dependency override.

### Recommendation

Use this as the primary UI reference and possible component donor, not as an application fork.

The best path is to build AgentChat's app shell ourselves, borrowing layout and interaction ideas:

- workspace rail
- channel sidebar
- message list grouping
- message row hover toolbar
- editor surface
- popover/dialog component patterns

Do not keep Convex. Replace the data layer with AgentChat Local API + SQLite from the start.

## Candidate 2: msgbyte/tailchat

### What Was Tested

- Cloned with shallow git clone.
- Inspected package metadata, README, server README, license, source layout, Docker files, and package scripts.
- Attempted dependency install.

### Evidence

- Commit checked: `70c1e2b`
- Last commit: `2026-06-11 23:57:49 +0800 ci(actions): update cache action to v4`
- License: Apache-2.0
- Root scripts include:

```bash
pnpm dev
pnpm dev:web
pnpm dev:server
pnpm build
```

- Repo shape includes web, desktop, mobile, server, plugins, admin, website, Docker, and microservice support.
- Server dependencies include MongoDB, Mongoose, Redis adapter, Socket.IO, Moleculer, plugins, admin UI, and deployment scripts.
- Install attempt:

```bash
pnpm install --frozen-lockfile
```

failed immediately:

```text
ERR_PNPM_LOCKFILE_BREAKING_CHANGE
Lockfile ... not compatible with current pnpm
```

### Fit for AgentChat

Strengths:

- Product philosophy is closer than normal chat apps: "not only IM", plugin-oriented, collaboration centered on chat.
- Apache-2.0 is permissive.
- Has mature concepts around workspaces, panels, plugins, desktop/mobile/web, and self-hosting.

Weaknesses:

- Far too heavy for AgentChat V1.
- Backend microservice architecture conflicts with AgentChat's local-first SQLite + terminal runtime.
- Running it properly likely requires MongoDB/Redis/service orchestration or Docker.
- The plugin system solves a broader platform problem than AgentChat needs.
- Direct fork would force us to remove more than we keep.

### Recommendation

Do not use Tailchat as the AgentChat base.

Use it only as a reference for:

- plugin framing
- workspace customization ideas
- how a chat-centered collaboration platform exposes extensions

It should not determine AgentChat's implementation architecture.

## Candidate 3: stoatchat/for-web

### What Was Tested

- Cloned with shallow git clone.
- Inspected README, license, package metadata, workspace layout, and client package.
- Attempted dependency install and dev start.

### Evidence

- Commit checked: `ef76dd1`
- Last commit: `2026-06-16 15:09:18 +0000 style: use macos native traffic lights (#1274)`
- License: AGPL-3.0
- Official setup expects:

```bash
git clone --recursive
mise install:frozen
mise build:deps
mise dev
```

- Local environment did not have `mise`.
- `pnpm install --frozen-lockfile` began installing about 1343 packages and eventually failed from registry timeout.
- `pnpm --filter client dev` failed because workspace dependencies expected by the repo setup were not present:

```text
ERR_PNPM_WORKSPACE_PKG_NOT_FOUND
@lingui-solid/babel-plugin-extract-messages@workspace:^
```

### Fit for AgentChat

Strengths:

- Strong Discord-like visual/product reference.
- Actively maintained.
- Rich client architecture and mature chat UX patterns.

Weaknesses:

- AGPL-3.0 is a major blocker for using it as a direct product base.
- Setup depends on mise and recursive/submodule-style workspace preparation.
- Client is SolidJS, while the most likely AgentChat path is React/Electron or Tauri/React.
- The app is built around a hosted or self-hosted Stoat/Revolt backend, not a local AgentChat API.
- Dependency graph is large.

### Recommendation

Do not use Stoat as the AgentChat base.

Use it only as a Discord-like visual reference, especially for:

- server/project rail
- channel list
- member list
- compact chat density
- macOS desktop affordances

Avoid copying AGPL code into AgentChat.

## UI Design Implication

AgentChat should implement its own app shell, but it should not invent a new visual language. The target is:

```text
Discord structure + Slack message density + Feishu-like per-message delivery detail
```

Recommended shell:

```text
[Project rail] [Channels / contacts sidebar] [Message timeline] [Members / workspace panel]
```

## AgentChat-Specific UI Additions

The main new UI compared to Slack/Discord is per-message delivery visibility.

Each message should show a compact delivery summary:

```text
3 read · 2 unread · 1 failed · 1 skipped
```

Clicking it opens a Feishu-like delivery detail popover or side sheet for that message:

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

Important: `Skip` is scoped to a delivery receipt:

```text
message_id + agent_id + workspace_session_id
```

It is not a global inbox action.

The right member panel should show aggregated agent state, but the primary skip/retry interaction belongs in the per-message delivery detail.

## Overall Recommendation

Do not fork a full open-source chat product as the AgentChat foundation.

Build AgentChat as a local-first app with its own data model and terminal runtime. Use open-source chat products as references:

1. Use `sanidhyy/slack-clone` as the closest UI/code reference for Slack-like React components.
2. Use `stoatchat/for-web` as a Discord visual reference only.
3. Use `tailchat` as a conceptual reference for plugin/noIM extensibility only.

This avoids the largest risks:

- cloud-first Convex backend
- enterprise chat server complexity
- AGPL license constraints
- non-local data model
- inability to embed terminal workspace cleanly

## Next Step

Design AgentChat's own UI spec around:

- project rail
- channel/contact sidebar
- main/subgroup message views
- agent/contact profile
- per-message delivery detail
- workspace open/focus affordance
- member panel aggregated state
- empty states and setup flows

After that, choose the implementation stack. A likely V1 stack is Electron or Tauri with React, SQLite, local loopback API, PTY terminal manager, `agc` CLI, and MCP server.

