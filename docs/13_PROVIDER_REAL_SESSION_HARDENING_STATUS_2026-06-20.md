# Provider-Real Session Hardening Status - 2026-06-20

This note records current validation evidence for the Provider-Real Session Hardening phase.

## Current Evidence

Verified on this machine:

```bash
npm run smoke:provider-preflight
```

Result: passed.

```bash
AGENTCHAT_LIVE_PROVIDERS=codex,claude,opencode npm run smoke:provider-workspaces
```

Result: passed.

```bash
AGENTCHAT_LIVE_PROVIDERS=hermes npm run smoke:provider-workspaces
```

Result: passed.

```bash
AGENTCHAT_LIVE_PROVIDERS=codex,claude,hermes,opencode npm run smoke:provider-workspaces
```

Result: passed.

```bash
AGENTCHAT_LIVE_PROVIDERS=codex AGENTCHAT_LIVE_RESTART_SMOKE=1 npm run smoke:provider-workspaces
```

Result: passed.

```bash
AGENTCHAT_LIVE_PROVIDERS=claude AGENTCHAT_LIVE_RESTART_SMOKE=1 npm run smoke:provider-workspaces
```

Result: passed.

```bash
AGENTCHAT_LIVE_PROVIDERS=opencode AGENTCHAT_LIVE_RESTART_SMOKE=1 npm run smoke:provider-workspaces
```

Result: passed.

```bash
AGENTCHAT_LIVE_PROVIDERS=hermes AGENTCHAT_LIVE_RESTART_SMOKE=1 npm run smoke:provider-workspaces
```

Result: passed.

This proves the current Codex, Claude Code, Hermes, and OpenCode preset paths can run the real tmux-hosted provider workspace smoke without using `agc real-agent`.

The smoke covers:

- real provider workspace launch through preset adapters
- Agent Directory probe before project membership
- normal user messages entering real provider workspaces
- provider execution of `agc ready`
- provider execution of `agc send --channel main`
- subgroup creation from a real provider workspace
- delivery receipt and message-stream assertions
- Codex, Claude Code, Hermes, and OpenCode restart into the same WorkspaceSession with recovery history
- queued receipts remaining unread until `agc ready` after restart

## Restart Smoke Note

Provider TUIs differ in whether pasted recovery context is echoed into tmux scrollback. Codex can expose the recovery marker in pane capture; Claude Code, Hermes, and OpenCode may consume or summarize the recovery prompt without echoing the original marker. The restart smoke should assert receipt state immediately after recovery write and then verify behavior through `agc ready` and `agc send`, rather than requiring every provider TUI to visibly echo the recovery marker.

## Hermes Runtime Notes

Hermes model/provider/auth configuration is now available through OpenAI Codex OAuth, and the default four-provider preflight passes:

```bash
npm run smoke:provider-preflight
```

Result: passed.

Hermes live TUI execution with the OpenAI Codex provider can report this after a successful `agc ready` tool call:

```text
Error: Codex response remained incomplete after 3 continuation attempts
```

AgentChat treats this marker as a visible provider runtime warning, not a fatal delivery error. The observed behavior is that the `agc ready` tool call succeeds and Hermes returns to a ready prompt, so blocking the next unread batch would incorrectly strand the workspace. Fatal errors remain fatal for provider preflight failures and configured CLI exits.

Hermes also uses a provider-aware `agc ready` delivery delay of at least 20 seconds so AgentChat does not inject the unread batch while Hermes is still closing the previous tool turn.

Hermes can summarize long terminal pastes in its own transcript. To avoid losing the actual instructions, AgentChat delivers Hermes unread batches as a compact pointer:

- the full batch is written under project `.agentchat/batches/`
- stdin receives a short unread-batch notice with the batch file path
- Hermes is instructed to read the file before acting

## Remaining Completion Gate

The main four-provider gate is now complete on this machine:

```bash
npm run smoke:provider-preflight
AGENTCHAT_LIVE_PROVIDERS=codex,claude,hermes,opencode npm run smoke:provider-workspaces
```

Restart verification has also passed:

```bash
AGENTCHAT_LIVE_PROVIDERS=codex AGENTCHAT_LIVE_RESTART_SMOKE=1 npm run smoke:provider-workspaces
AGENTCHAT_LIVE_PROVIDERS=claude AGENTCHAT_LIVE_RESTART_SMOKE=1 npm run smoke:provider-workspaces
AGENTCHAT_LIVE_PROVIDERS=opencode AGENTCHAT_LIVE_RESTART_SMOKE=1 npm run smoke:provider-workspaces
AGENTCHAT_LIVE_PROVIDERS=hermes AGENTCHAT_LIVE_RESTART_SMOKE=1 npm run smoke:provider-workspaces
```
