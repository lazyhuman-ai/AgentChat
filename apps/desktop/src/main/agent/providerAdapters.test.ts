import { describe, expect, it } from "vitest";

import {
  buildProviderLaunchPlan,
  buildProviderResumePlan,
  findProviderExecutable,
  hermesStatusHasInferenceCredential,
  resolveProviderLaunchCommand,
  runProviderPreflight
} from "./providerAdapters";
import { presetProviderGuides, type PresetProviderId } from "../../shared/providerCatalog";

const baseInput = {
  onboardingText: "AgentChat onboarding context",
  onboardingFilePath: "/tmp/agentchat-onboarding.md",
  projectPath: "/tmp/project",
  participantName: "Agent Alias"
};

describe("providerAdapters", () => {
  it("keeps Agent Directory preset guide details aligned with provider adapters", () => {
    const expected: Record<PresetProviderId, { launchTokens: string[]; resumeProbeTokens: string[] }> = {
      codex: {
        launchTokens: ["--dangerously-bypass-approvals-and-sandbox", "--cd", "-c", "<agentchat_onboarding_prompt>"],
        resumeProbeTokens: ["codex exec", "codex exec resume", "remembered token"]
      },
      claude: {
        launchTokens: ["--dangerously-skip-permissions", "--add-dir", "--session-id", "--append-system-prompt", "--name"],
        resumeProbeTokens: ["claude -p", "--resume <id>", "remembered token"]
      },
      hermes: {
        launchTokens: ["--tui", "--yolo"],
        resumeProbeTokens: ["hermes chat --yolo -Q -q", "hermes chat --yolo -Q --resume <session_id> -q", "remembered token"]
      },
      opencode: {
        launchTokens: ["<project_path>", "--prompt <agentchat_onboarding>"],
        resumeProbeTokens: ["opencode run", "--session <session_id>", "remembered token"]
      }
    };

    for (const provider of Object.keys(expected) as PresetProviderId[]) {
      const guide = presetProviderGuides[provider];
      const launchPlan = buildProviderLaunchPlan({
        ...baseInput,
        provider,
        command: guide.defaultCommand,
        args: []
      });
      const probeResumePlan = buildProviderResumePlan({
        provider,
        sessionId: "session-id",
        projectPath: "/tmp/project",
        prompt: "Reply with previous token",
        interactive: false
      });

      expect(launchPlan.command?.endsWith(guide.defaultCommand)).toBe(true);
      expect(guide.interactiveLaunch.join(" ")).not.toContain("agc real-agent");
      expect(launchPlan.summary).not.toContain("Legacy");

      for (const token of expected[provider].launchTokens) {
        expect(guide.interactiveLaunch.join(" ")).toContain(token);
      }

      for (const token of expected[provider].resumeProbeTokens) {
        expect(guide.resumeProbe).toContain(token);
      }
      expect(probeResumePlan.summary).not.toContain("Custom");
    }
  });

  it("launches Claude Code with AgentChat onboarding as appended system prompt", () => {
    const plan = buildProviderLaunchPlan({
      ...baseInput,
      provider: "claude",
      command: "claude",
      args: ["--permission-mode", "default"],
      externalSessionId: "11111111-1111-4111-8111-111111111111"
    });

    expect(plan.provider).toBe("claude");
    expect(plan.onboardingDelivery).toBe("system_prompt");
    expect(plan.args).toEqual([
      "--dangerously-skip-permissions",
      "--add-dir",
      "/tmp/project",
      "--session-id",
      "11111111-1111-4111-8111-111111111111",
      "--append-system-prompt",
      "AgentChat onboarding context",
      "--name",
      "Agent Alias",
      "--permission-mode",
      "default"
    ]);
  });

  it("launches Codex with AgentChat onboarding as the initial interactive prompt", () => {
    const plan = buildProviderLaunchPlan({
      ...baseInput,
      provider: "codex",
      command: "codex",
      args: ["--search"]
    });

    expect(plan.provider).toBe("codex");
    expect(plan.onboardingDelivery).toBe("launch_arg");
    expect(plan.args).toEqual([
      "--dangerously-bypass-approvals-and-sandbox",
      "--cd",
      "/tmp/project",
      "-c",
      'projects."/tmp/project".trust_level="trusted"',
      "--search",
      "AgentChat onboarding context"
    ]);
  });

  it("launches OpenCode with AgentChat onboarding through --prompt", () => {
    const plan = buildProviderLaunchPlan({
      ...baseInput,
      provider: "opencode",
      command: "opencode",
      args: ["--model", "provider/model"]
    });

    expect(plan.provider).toBe("opencode");
    expect(plan.onboardingDelivery).toBe("launch_arg");
    expect(plan.args).toEqual(["--model", "provider/model", "/tmp/project", "--prompt", "AgentChat onboarding context"]);
  });

  it("launches Hermes as an interactive TUI and marks onboarding for stdin delivery", () => {
    const plan = buildProviderLaunchPlan({
      ...baseInput,
      provider: "hermes",
      command: "hermes",
      args: []
    });

    expect(plan.provider).toBe("hermes");
    expect(plan.onboardingDelivery).toBe("stdin");
    expect(plan.args).toEqual(["--tui", "--yolo"]);
  });

  it("keeps Hermes in TUI mode when custom preset args are supplied", () => {
    const plan = buildProviderLaunchPlan({
      ...baseInput,
      provider: "hermes",
      command: "hermes",
      args: ["--model", "anthropic/claude-opus-4.6"]
    });

    expect(plan.args).toEqual(["--model", "anthropic/claude-opus-4.6", "--tui", "--yolo"]);
  });

  it("keeps legacy agc real-agent as bridge compatibility instead of a provider launch", () => {
    const plan = buildProviderLaunchPlan({
      ...baseInput,
      provider: "codex",
      command: "agc",
      args: ["real-agent", "--provider", "codex"]
    });

    expect(plan.onboardingDelivery).toBe("none");
    expect(plan.summary).toContain("Legacy");
  });

  it("keeps explicit launch commands and can resolve preset defaults", () => {
    expect(resolveProviderLaunchCommand("codex", "/custom/bin/codex")).toBe("/custom/bin/codex");
    expect(resolveProviderLaunchCommand("custom")).toBeUndefined();
    expect(resolveProviderLaunchCommand("opencode")).toMatch(/opencode$/);
  });

  it("resolves preset default bare commands through provider search paths", () => {
    const resolvedCodex = resolveProviderLaunchCommand("codex", "codex");

    expect(resolvedCodex).toBe(findProviderExecutable("codex"));
    expect(resolvedCodex).not.toBe("codex");
  });

  it("models official interactive resume arguments for preset providers", () => {
    expect(
      buildProviderResumePlan({
        provider: "codex",
        sessionId: "codex-session",
        projectPath: "/tmp/project",
        prompt: "AgentChat recovery"
      }).args
    ).toEqual([
      "resume",
      "--dangerously-bypass-approvals-and-sandbox",
      "--cd",
      "/tmp/project",
      "-c",
      'projects."/tmp/project".trust_level="trusted"',
      "codex-session",
      "AgentChat recovery"
    ]);

    expect(
      buildProviderResumePlan({
        provider: "claude",
        sessionId: "claude-session",
        projectPath: "/tmp/project",
        prompt: "AgentChat recovery"
      }).args
    ).toEqual(["--dangerously-skip-permissions", "--add-dir", "/tmp/project", "--resume", "claude-session", "AgentChat recovery"]);

    expect(
      buildProviderResumePlan({
        provider: "opencode",
        sessionId: "opencode-session",
        projectPath: "/tmp/project",
        prompt: "AgentChat recovery"
      }).args
    ).toEqual(["/tmp/project", "--session", "opencode-session", "--prompt", "AgentChat recovery"]);

    expect(
      buildProviderResumePlan({
        provider: "hermes",
        sessionId: "hermes-session",
        projectPath: "/tmp/project",
        prompt: "AgentChat recovery"
      }).args
    ).toEqual(["--tui", "--yolo", "--resume", "hermes-session"]);
  });

  it("models non-interactive resume arguments for preset provider probes", () => {
    expect(
      buildProviderResumePlan({
        provider: "codex",
        sessionId: "codex-session",
        projectPath: "/tmp/project",
        prompt: "Reply with previous token",
        interactive: false,
        outputLastMessagePath: "/tmp/project/codex-second.txt"
      }).args
    ).toEqual([
      "exec",
      "resume",
      "--dangerously-bypass-approvals-and-sandbox",
      "--skip-git-repo-check",
      "--json",
      "--output-last-message",
      "/tmp/project/codex-second.txt",
      "codex-session",
      "Reply with previous token"
    ]);

    expect(
      buildProviderResumePlan({
        provider: "claude",
        sessionId: "claude-session",
        projectPath: "/tmp/project",
        prompt: "Reply with previous token",
        interactive: false
      }).args
    ).toEqual([
      "-p",
      "--permission-mode",
      "bypassPermissions",
      "--output-format",
      "text",
      "--resume",
      "claude-session",
      "Reply with previous token"
    ]);

    expect(
      buildProviderResumePlan({
        provider: "hermes",
        sessionId: "hermes-session",
        projectPath: "/tmp/project",
        prompt: "Reply with previous token",
        interactive: false
      }).args
    ).toEqual(["chat", "--yolo", "-Q", "--resume", "hermes-session", "-q", "Reply with previous token"]);

    expect(
      buildProviderResumePlan({
        provider: "opencode",
        sessionId: "opencode-session",
        projectPath: "/tmp/project",
        prompt: "Reply with previous token",
        interactive: false
      }).args
    ).toEqual([
      "run",
      "--format",
      "json",
      "--dangerously-skip-permissions",
      "--dir",
      "/tmp/project",
      "--session",
      "opencode-session",
      "Reply with previous token"
    ]);
  });

  it("preserves configured provider args in interactive and probe resume plans", () => {
    expect(
      buildProviderResumePlan({
        provider: "codex",
        args: ["--model", "gpt-5.2-codex"],
        sessionId: "codex-session",
        projectPath: "/tmp/project",
        prompt: "AgentChat recovery"
      }).args
    ).toEqual([
      "resume",
      "--dangerously-bypass-approvals-and-sandbox",
      "--cd",
      "/tmp/project",
      "-c",
      'projects."/tmp/project".trust_level="trusted"',
      "--model",
      "gpt-5.2-codex",
      "codex-session",
      "AgentChat recovery"
    ]);

    expect(
      buildProviderResumePlan({
        provider: "claude",
        args: ["--model", "opus"],
        sessionId: "claude-session",
        projectPath: "/tmp/project",
        prompt: "Reply with previous token",
        interactive: false
      }).args
    ).toEqual([
      "-p",
      "--permission-mode",
      "bypassPermissions",
      "--output-format",
      "text",
      "--resume",
      "claude-session",
      "--model",
      "opus",
      "Reply with previous token"
    ]);

    expect(
      buildProviderResumePlan({
        provider: "opencode",
        args: ["--model", "anthropic/claude-sonnet-4.6"],
        sessionId: "opencode-session",
        projectPath: "/tmp/project",
        prompt: "Reply with previous token",
        interactive: false
      }).args
    ).toEqual([
      "run",
      "--format",
      "json",
      "--dangerously-skip-permissions",
      "--dir",
      "/tmp/project",
      "--session",
      "opencode-session",
      "--model",
      "anthropic/claude-sonnet-4.6",
      "Reply with previous token"
    ]);

    expect(
      buildProviderResumePlan({
        provider: "hermes",
        args: ["--model", "openrouter/openai/gpt-5"],
        sessionId: "hermes-session",
        projectPath: "/tmp/project",
        prompt: "Reply with previous token",
        interactive: false
      }).args
    ).toEqual([
      "chat",
      "--yolo",
      "-Q",
      "--resume",
      "hermes-session",
      "--model",
      "openrouter/openai/gpt-5",
      "-q",
      "Reply with previous token"
    ]);
  });

  it("detects Hermes setup-required status before launching a workspace", () => {
    const result = runProviderPreflight({
      provider: "hermes",
      command: "hermes",
      runCommand: () => `
◆ Configuration
  Model:        anthropic/claude-opus-4.6

◆ API Keys
  OpenRouter    ✗ (not set)
  Anthropic     ✗ (not set)

◆ Auth Providers
  Nous Portal   ✗ not logged in (run: hermes portal)
  OpenAI Codex  ✗ not logged in (run: hermes model)
    No Codex credentials stored. Run hermes auth

◆ Terminal Backend
  Backend:      local
`
    });

    expect(result.ok).toBe(false);
    expect(result.reason).toContain("no usable model provider");
    expect(result.action).toContain("hermes setup --quick");
    expect(result.action).toContain("hermes portal");
    expect(result.action).toContain("hermes model");
    expect(result.action).toContain("hermes auth");
    expect(result.action).toContain("selected Anthropic model has no Anthropic API key");
    expect(result.logs).toContain("hermes status model=anthropic/claude-opus-4.6");
  });

  it("runs a lightweight launch preflight for non-Hermes preset providers", () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const codexCommand = findProviderExecutable("codex");
    const result = runProviderPreflight({
      provider: "codex",
      command: "codex",
      runCommand: (command, args) => {
        calls.push({ command, args });
        return "codex-cli 1.2.3\n";
      }
    });

    expect(result.ok).toBe(true);
    expect(result.logs).toContain("preflight version=codex-cli 1.2.3");
    expect(result.logs).toContain(`preflight command=${codexCommand}`);
    expect(calls).toEqual([{ command: codexCommand, args: ["--version"] }]);
  });

  it("logs the resolved preset command when command is omitted", () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const result = runProviderPreflight({
      provider: "opencode",
      runCommand: (command, args) => {
        calls.push({ command, args });
        return "1.2.3\n";
      }
    });

    expect(result.ok).toBe(true);
    expect(result.logs.some((line) => /^preflight command=.*opencode$/.test(line))).toBe(true);
    expect(calls).toEqual([{ command: expect.stringMatching(/opencode$/), args: ["--version"] }]);
  });

  it("rejects non-Hermes preset providers when the launch preflight fails", () => {
    const result = runProviderPreflight({
      provider: "opencode",
      command: "opencode",
      runCommand: () => {
        throw new Error("spawn ENOENT");
      }
    });

    expect(result.ok).toBe(false);
    expect(result.reason).toContain("opencode CLI did not pass");
    expect(result.action).toContain("opencode --version");
  });

  it("rejects legacy bridge commands as preset provider preflight", () => {
    const result = runProviderPreflight({
      provider: "codex",
      command: "agc",
      runCommand: () => {
        throw new Error("should not run");
      }
    });

    expect(result.ok).toBe(false);
    expect(result.reason).toContain("not a real preset provider session");
    expect(result.action).toContain("real CLI");
    expect(result.logs).toContain("preflight=failed: legacy-bridge-not-real-provider");
  });

  it("accepts Hermes status when an inference credential is configured", () => {
    expect(
      hermesStatusHasInferenceCredential(`
◆ API Keys
  OpenRouter    ✓ configured

◆ Terminal Backend
  Backend:      local
`)
    ).toBe(true);
  });

  it("accepts Hermes status when an auth provider is logged in", () => {
    expect(
      hermesStatusHasInferenceCredential(`
◆ API Keys
  OpenRouter    ✗ (not set)

◆ Auth Providers
  OpenAI Codex  ✓ logged in

◆ Terminal Backend
  Backend:      local
`)
    ).toBe(true);
  });

  it("accepts Hermes status when an API-key provider is configured", () => {
    expect(
      hermesStatusHasInferenceCredential(`
◆ API Keys
  OpenRouter    ✗ (not set)

◆ API-Key Providers
  Kimi / Moonshot  ✓ configured

◆ Messaging Platforms
  Slack         ✓ configured
`)
    ).toBe(true);
  });

  it("does not treat Hermes messaging platform configuration as inference credentials", () => {
    expect(
      hermesStatusHasInferenceCredential(`
◆ API Keys
  OpenRouter    ✗ (not set)

◆ Auth Providers
  OpenAI Codex  ✗ not logged in

◆ API-Key Providers
  Kimi / Moonshot  ✗ not configured

◆ Messaging Platforms
  Slack         ✓ configured
`)
    ).toBe(false);
  });
});
