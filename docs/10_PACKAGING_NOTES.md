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
- `agc` CLI resource
- AgentChat MCP server resource
- `AgentChat` bundle executable and AgentChat Info.plist metadata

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

The manual checklist behind that smoke is:

1. Run `npm run dist:mac`.
2. Start `apps/desktop/release/mac-arm64/AgentChat.app`.
3. Confirm the packaged app creates or opens its SQLite database.
4. Confirm `Contents/Resources/agc/index.js` exists.
5. Confirm `Contents/Resources/mcp-server/index.js` exists.
6. Confirm `Contents/MacOS/AgentChat` exists and `Info.plist` names `AgentChat`.
