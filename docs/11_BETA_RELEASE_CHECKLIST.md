# AgentChat Beta Release Checklist

This checklist defines the current beta release standard for AgentChat V1.

## Required Gate

Run the full beta gate before claiming a beta build is releasable:

```bash
npm run release:beta
```

The gate runs, in order:

1. `npm run typecheck`
2. `npm run lint`
3. `npm run test`
4. `npm run dist:mac`
5. `npm run smoke:packaged-ui`

For real provider-session release verification, run the explicit real-provider gate:

```bash
npm run release:real-providers
```

This opt-in gate is separate from the default beta gate because it consumes real provider sessions and requires locally installed/authenticated Codex, Claude Code, Hermes, and OpenCode CLIs. It runs the beta gate first, then runs `smoke:provider-workspaces`, `smoke:agent-roundtrip-ui`, and `smoke:agent-collaboration-ui`.

The packaged UI smoke is a package-health gate. It verifies the bundle starts, native modules match Electron's ABI, bundled `agc` and MCP resources exist, the app can find provider CLIs from a GUI-like minimal `PATH`, and a provider workspace can be opened. It is not a substitute for the opt-in four-provider real session smoke.

Do not run `dist:mac` and `lint` concurrently. Electron Vite may create transient config files during build.

## Functional Scope

The beta must preserve these user-visible flows:

- open packaged `AgentChat.app`
- render the Slack/Discord-like chat shell
- create a parent project group from the project rail
- switch the active project group
- send a user message into the active channel
- inspect per-message delivery receipts
- skip and retry a specific failed delivery receipt
- open the active project's agent workspace terminal
- show provider runtime status changes in the UI when a workspace starts, exits, or enters an error state
- reject preset agent import when provider preflight fails, with a visible setup action such as `hermes setup --quick`
- deliver unread messages through `agc ready`
- restart a real provider workspace into the same `WorkspaceSession` with full recovery history, while queued receipts remain unread until that provider executes `agc ready`
- send an agent message through `agc send --channel`
- complete a real three-round user-message loop with Codex, Claude Code, Hermes, and OpenCode workspaces when local provider CLIs are configured, verified by `release:real-providers`
- complete a packaged natural-language collaboration loop where Codex is appointed manager, coordinates Claude Code backend work and Hermes frontend work through group messages, and announces completion, verified by `release:real-providers`
- create a subgroup through `agc subgroup create`
- call equivalent MCP tools through the AgentChat MCP server

## Packaging Scope

The beta package is a local unsigned macOS app:

```text
apps/desktop/release/mac-arm64/AgentChat.app
```

It must include:

- bundled renderer and Electron main process
- SQLite and PTY runtime dependencies
- `Contents/MacOS/AgentChat`
- `Contents/Resources/agc/index.js`
- `Contents/Resources/mcp-server/index.js`
- `Info.plist` metadata naming AgentChat
- Electron-ABI native modules copied into the package, with local development dependencies restored to the Node ABI after packaging

## Known Beta Limitations

- The app is unsigned and not notarized.
- The package is not size optimized.
- V1 is single-human-user locally.
- V1 does not parse terminal output into group messages.
- V1 does not provide hosted sync, remote auth, or multi-device collaboration.
- Full real-agent release verification requires working Codex, Claude Code, Hermes, and OpenCode CLIs.
- `agc real-agent` is retained only as a compatibility bridge and is not an accepted substitute for the real interactive provider-session smoke.

These are acceptable beta limitations. Regressions in the required gate or functional scope are not acceptable beta limitations.
