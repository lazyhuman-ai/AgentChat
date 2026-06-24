# Hermes Real Provider Setup Runbook

Hermes is a required preset provider for the full Provider-Real Session Hardening gate.

AgentChat must not treat Hermes as complete through a skipped provider, a mock provider, or `agc real-agent`. Hermes must pass the same real-provider preflight and live workspace smoke as Codex, Claude Code, and OpenCode.

## Current Failure Shape

When Hermes is installed but not configured for inference, `npm run smoke:provider-preflight` fails before live workspace startup.

Typical current status:

```text
Hermes is installed but no usable model provider or auth credential is configured.
```

This is a setup blocker, not an AgentChat bridge or delivery success.

## Required User Setup

Run Hermes setup commands in a normal terminal where browser login, secret entry, or interactive provider selection can complete:

```bash
hermes status
hermes setup --quick
hermes model
hermes portal
hermes auth
```

Not every command is always required. The goal is that `hermes status` shows at least one inference-capable provider credential or login state in one of these sections:

- `API Keys`
- `Auth Providers`
- `API-Key Providers`

Messaging-platform configuration such as Slack, Discord, or Feishu is not enough. AgentChat needs Hermes to be able to run model inference in its CLI/TUI.

## Verification Sequence

After configuring Hermes, run:

```bash
npm run smoke:provider-preflight
```

This must pass for all four preset providers.

Then run:

```bash
AGENTCHAT_LIVE_PROVIDERS=codex,claude,hermes,opencode npm run smoke:provider-workspaces
```

For restart coverage after the four-provider collaboration gate is clean, run:

```bash
AGENTCHAT_LIVE_PROVIDERS=hermes AGENTCHAT_LIVE_RESTART_SMOKE=1 npm run smoke:provider-workspaces
```

Hermes can be marked complete when the preflight, live workspace smoke, and restart smoke pass against the real Hermes CLI/TUI session.

## Runtime Error Triage

If preflight passes but the live workspace smoke fails with:

```text
Codex response remained incomplete after 3 continuation attempts
```

Hermes authentication is no longer the blocker. The active Hermes inference provider/model did not complete the tail of the real TUI turn.

If the tool call preceding this marker succeeded, AgentChat treats the marker as a visible runtime warning rather than a fatal delivery error. In the observed OpenAI Codex provider case, Hermes executed `agc ready`, returned to its ready prompt, and could receive the next unread batch after a short settle delay.

Recommended checks:

```bash
hermes status
hermes chat --yolo -Q -q "Reply exactly: hermes-runtime-ok"
hermes model
```

If the simple `hermes chat` command does not reliably return `hermes-runtime-ok`, fix Hermes/OpenAI Codex provider health or select another Hermes inference provider/model before rerunning AgentChat's four-provider smoke.

## AgentChat Expectations

AgentChat should continue to enforce these rules:

- `hermes status` preflight blocks unconfigured Hermes before workspace startup.
- Hermes runtime provider warnings such as Codex continuation exhaustion remain visible but do not block the next unread batch when the workspace is still alive.
- Hermes preset launch uses `hermes --tui --yolo`.
- Hermes non-interactive resume probe uses `hermes chat --yolo -Q --resume <session_id> -q <prompt>`. Do not use global `hermes --resume <session_id> -z <prompt>` as a probe substitute; current Hermes creates a new oneshot session on that path.
- Hermes onboarding is delivered through terminal stdin after TUI startup.
- Hermes `agc ready` delivery uses provider-aware tmux input and a minimum 20 second settle delay before injecting unread batches.
- Hermes unread batches are delivered as compact batch-file pointers because Hermes may summarize long terminal pastes in its transcript. The full batch is stored under project `.agentchat/batches/`, and Hermes must read that file before acting.
- Hermes failures and warnings remain visible in UI/runtime state instead of silently becoming unread queues.

If future Hermes CLI flags change, update the preset adapter, Agent Directory guide, README, and this runbook together.
