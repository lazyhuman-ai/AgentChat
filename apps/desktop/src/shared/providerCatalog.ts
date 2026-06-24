export type PresetProviderId = "codex" | "claude" | "hermes" | "opencode";

export interface PresetProviderGuide {
  id: PresetProviderId;
  displayName: string;
  defaultCommand: string;
  interactiveLaunch: string[];
  onboarding: string;
  preflight: string;
  resumeProbe: string;
  stdinDelivery: string;
}

export const presetProviderGuides: Record<PresetProviderId, PresetProviderGuide> = {
  codex: {
    id: "codex",
    displayName: "Codex",
    defaultCommand: "codex",
    interactiveLaunch: [
      "codex",
      "--dangerously-bypass-approvals-and-sandbox",
      "--cd <project_path>",
      "-c projects.\"<project_path>\".trust_level=\"trusted\"",
      "<agentchat_onboarding_prompt>"
    ],
    onboarding: "launch argument initial prompt",
    preflight: "codex --version",
    resumeProbe: "codex exec ... then codex exec resume <thread_id> ...; round 2 must return the round 1 remembered token",
    stdinDelivery: "tmux paste-buffer for multiline AgentChat batches"
  },
  claude: {
    id: "claude",
    displayName: "Claude Code",
    defaultCommand: "claude",
    interactiveLaunch: [
      "claude",
      "--dangerously-skip-permissions",
      "--add-dir <project_path>",
      "--session-id <workspace_external_session_id>",
      "--append-system-prompt <agentchat_onboarding>",
      "--name <participant_alias>"
    ],
    onboarding: "official fixed session id, appended system prompt, and participant alias name",
    preflight: "claude --version",
    resumeProbe: "claude -p ... then claude -p --resume <id> ...; round 2 must return the round 1 remembered token",
    stdinDelivery: "attached PTY bracketed paste followed by Enter"
  },
  hermes: {
    id: "hermes",
    displayName: "Hermes",
    defaultCommand: "hermes",
    interactiveLaunch: ["hermes", "--tui", "--yolo"],
    onboarding: "terminal stdin after TUI startup",
    preflight: "hermes status must show a configured inference credential or login",
    resumeProbe: "hermes chat --yolo -Q -q ... then hermes sessions export ... then hermes chat --yolo -Q --resume <session_id> -q ...; round 2 must return the round 1 remembered token",
    stdinDelivery: "tmux literal send-keys after TUI startup"
  },
  opencode: {
    id: "opencode",
    displayName: "OpenCode",
    defaultCommand: "opencode",
    interactiveLaunch: ["opencode", "<project_path>", "--prompt <agentchat_onboarding>"],
    onboarding: "official --prompt argument",
    preflight: "opencode --version",
    resumeProbe: "opencode run ... then opencode run --session <session_id> ...; round 2 must return the round 1 remembered token",
    stdinDelivery: "attached PTY bracketed paste followed by Enter"
  }
};

export function isPresetProviderId(value: string): value is PresetProviderId {
  return value === "codex" || value === "claude" || value === "hermes" || value === "opencode";
}
