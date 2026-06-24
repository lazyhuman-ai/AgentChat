# AgentChat Packaging Notes

## Current V1 Package

`npm run dist:mac` creates a local unsigned macOS app at:

```text
apps/desktop/release/mac-arm64/AgentChat.app
```

The package is intentionally a local smoke build, not a distribution-ready signed artifact.

Included runtime pieces:

- bundled Electron renderer and main process
- local SQLite runtime dependencies
- terminal native dependencies
- tmux-backed workspace runtime support
- `agc` CLI resource
- AgentChat MCP server resource
- `AgentChat` bundle executable and AgentChat Info.plist metadata

`dist:mac` must rebuild native dependencies for the Electron runtime before packaging, copy those Electron-ABI modules into the app bundle, then restore local workspace dependencies to the normal Node ABI. Packaged smoke should fail if copied native modules were built for the wrong runtime ABI.

## Known Limitations

- The app is unsigned.
- The app is not notarized.
- The packaging script currently copies broad runtime dependencies for reliability instead of producing a size-optimized app.
- Distribution outside the local machine may trigger macOS Gatekeeper warnings until signing and notarization are added.

## Smoke Verification

The V1 packaging smoke is automated:

```bash
npm run smoke:packaged-ui
```

The real-provider packaged smokes are opt-in because they consume local provider sessions:

```bash
npm run smoke:agent-roundtrip-ui
npm run smoke:agent-collaboration-ui
```

The smoke verifies that the packaged bundle contains the runtime resources and that the UI can open a workspace. The manual checklist behind that smoke is:

1. Run `npm run dist:mac`.
2. Start `apps/desktop/release/mac-arm64/AgentChat.app`.
3. Confirm the packaged app creates or opens its SQLite database.
4. Confirm `Contents/Resources/agc/index.js` exists.
5. Confirm `Contents/Resources/mcp-server/index.js` exists.
6. Confirm `Contents/MacOS/AgentChat` exists and `Info.plist` names `AgentChat`.
7. Confirm the packaged app can find the configured provider CLI even when launched with a GUI-like minimal `PATH`.
8. Confirm Codex first-run project trust prompts are visible in the real workspace instead of being mistaken for an AgentChat launch failure.
9. Confirm packaged smokes reject the legacy `agc real-agent` bridge banner as a false success signal.
10. For real-provider release verification, run `npm run release:real-providers` to confirm Codex, Claude Code, Hermes, and OpenCode can start as real interactive tmux-hosted sessions and complete three user-message reply rounds.
