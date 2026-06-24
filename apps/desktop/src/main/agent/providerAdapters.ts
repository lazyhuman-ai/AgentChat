import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

import { presetProviderGuides, type PresetProviderId } from "../../shared/providerCatalog";

export type PresetProvider = "codex" | "claude" | "hermes" | "opencode";
export type AgentProvider = PresetProvider | "custom";

export interface ProviderLaunchInput {
  provider?: string;
  command?: string;
  args?: string[];
  externalSessionId?: string | null;
  onboardingText: string;
  onboardingFilePath: string;
  projectPath: string;
  participantName: string;
}

export interface ProviderLaunchPlan {
  provider: AgentProvider;
  command?: string;
  args: string[];
  onboardingDelivery: "launch_arg" | "system_prompt" | "stdin" | "none";
  summary: string;
}

export interface ProviderPreflightResult {
  ok: boolean;
  provider: AgentProvider;
  reason?: string;
  action?: string;
  logs: string[];
}

export interface ProviderResumePlanInput {
  provider?: string;
  args?: string[];
  sessionId: string;
  projectPath: string;
  prompt: string;
  interactive?: boolean;
  outputLastMessagePath?: string;
}

export interface ProviderResumePlan {
  provider: AgentProvider;
  args: string[];
  summary: string;
}

export function normalizeProvider(provider?: string): AgentProvider {
  if (provider === "codex" || provider === "claude" || provider === "hermes" || provider === "opencode") {
    return provider;
  }

  return "custom";
}

export function defaultCommandForProvider(provider: AgentProvider): string | undefined {
  if (provider === "custom") {
    return undefined;
  }

  return presetProviderGuides[provider as PresetProviderId].defaultCommand;
}

export function executableCandidates(provider: PresetProvider): string[] {
  const executable = defaultCommandForProvider(provider) ?? provider;
  const pathCandidates = (process.env.PATH ?? "")
    .split(":")
    .filter(Boolean)
    .map((dir) => join(dir, executable));
  const nvmBinCandidates: string[] = [];
  const nvmVersionsDir = join(homedir(), ".nvm", "versions", "node");

  if (existsSync(nvmVersionsDir)) {
    for (const version of readdirSync(nvmVersionsDir).sort().reverse()) {
      nvmBinCandidates.push(join(nvmVersionsDir, version, "bin", executable));
    }
  }

  if (provider === "codex") {
    return ["/Applications/Codex.app/Contents/Resources/codex", ...nvmBinCandidates, ...pathCandidates];
  }

  if (provider === "hermes") {
    return [join(homedir(), ".local", "bin", "hermes"), ...nvmBinCandidates, ...pathCandidates];
  }

  return [...nvmBinCandidates, ...pathCandidates];
}

export function findProviderExecutable(provider: AgentProvider, command?: string): string {
  if (command?.trim()) {
    const requestedCommand = command.trim();
    const defaultCommand = defaultCommandForProvider(provider);

    if (provider === "custom" || requestedCommand !== defaultCommand) {
      return requestedCommand;
    }
  }

  if (provider === "custom") {
    throw new Error("Custom CLI command is required");
  }

  const found = executableCandidates(provider).find((candidate) => existsSync(candidate));

  if (!found) {
    throw new Error(`${provider} CLI was not found`);
  }

  return found;
}

export function resolveProviderLaunchCommand(provider: AgentProvider, command?: string): string | undefined {
  if (command?.trim()) {
    const requestedCommand = command.trim();
    const defaultCommand = defaultCommandForProvider(provider);

    if (provider === "custom" || requestedCommand !== defaultCommand) {
      return requestedCommand;
    }
  }

  if (provider === "custom") {
    return undefined;
  }

  try {
    return findProviderExecutable(provider);
  } catch {
    return defaultCommandForProvider(provider);
  }
}

export function buildProviderLaunchPlan(input: ProviderLaunchInput): ProviderLaunchPlan {
  const provider = normalizeProvider(input.provider);
  const command = resolveProviderLaunchCommand(provider, input.command);
  const args = input.args ?? [];

  if (!command) {
    return {
      provider,
      command,
      args,
      onboardingDelivery: "none",
      summary: "No configured CLI command."
    };
  }

  if (basename(command) === "agc" && args[0] === "real-agent") {
    return {
      provider,
      command,
      args,
      onboardingDelivery: "none",
      summary: "Legacy agc real-agent bridge mode."
    };
  }

  if (!input.provider) {
    return {
      provider,
      command,
      args,
      onboardingDelivery: "none",
      summary: "Custom direct launch without provider-specific onboarding."
    };
  }

  if (provider === "claude") {
    return {
      provider,
      command,
      args: [
        "--dangerously-skip-permissions",
        "--add-dir",
        input.projectPath,
        ...(input.externalSessionId ? ["--session-id", input.externalSessionId] : []),
        "--append-system-prompt",
        input.onboardingText,
        "--name",
        input.participantName,
        ...args
      ],
      onboardingDelivery: "system_prompt",
      summary: "Claude Code interactive session with AgentChat onboarding appended to the system prompt and permissions opened for AgentChat tools."
    };
  }

  if (provider === "codex") {
    return {
      provider,
      command,
      args: [
        "--dangerously-bypass-approvals-and-sandbox",
        "--cd",
        input.projectPath,
        "-c",
        `projects.${JSON.stringify(input.projectPath)}.trust_level="trusted"`,
        ...args,
        input.onboardingText
      ],
      onboardingDelivery: "launch_arg",
      summary: "Codex interactive session with AgentChat onboarding passed as the initial prompt and sandbox bypassed for AgentChat tools."
    };
  }

  if (provider === "opencode") {
    return {
      provider,
      command,
      args: [...args, input.projectPath, "--prompt", input.onboardingText],
      onboardingDelivery: "launch_arg",
      summary: "OpenCode interactive session in the project path with AgentChat onboarding passed through --prompt."
    };
  }

  if (provider === "hermes") {
    return {
      provider,
      command,
      args: ensureFlags(args, ["--tui", "--yolo"]),
      onboardingDelivery: "stdin",
      summary: "Hermes interactive session with dangerous command prompts bypassed and AgentChat onboarding delivered after TUI startup."
    };
  }

  return {
    provider,
    command,
    args,
    onboardingDelivery: "stdin",
    summary: "Custom CLI session with AgentChat onboarding delivered after startup."
  };
}

export function buildProviderResumePlan(input: ProviderResumePlanInput): ProviderResumePlan {
  const provider = normalizeProvider(input.provider);
  const interactive = input.interactive ?? true;
  const args = input.args ?? [];

  if (provider === "codex") {
    const resumeArgs = interactive
      ? [
          "resume",
          "--dangerously-bypass-approvals-and-sandbox",
          "--cd",
          input.projectPath,
          "-c",
          `projects.${JSON.stringify(input.projectPath)}.trust_level="trusted"`,
          ...args,
          input.sessionId,
          input.prompt
        ]
      : [
          "exec",
          "resume",
          "--dangerously-bypass-approvals-and-sandbox",
          "--skip-git-repo-check",
          "--json",
          ...args,
          ...(input.outputLastMessagePath ? ["--output-last-message", input.outputLastMessagePath] : []),
          input.sessionId,
          input.prompt
        ];

    return {
      provider,
      args: resumeArgs,
      summary: interactive
        ? "Codex interactive resume with AgentChat prompt delivered through the official resume command."
        : "Codex non-interactive resume uses `codex exec resume <session_id> <prompt>`."
    };
  }

  if (provider === "claude") {
    return {
      provider,
      args: interactive
        ? ["--dangerously-skip-permissions", "--add-dir", input.projectPath, "--resume", input.sessionId, ...args, input.prompt]
        : ["-p", "--permission-mode", "bypassPermissions", "--output-format", "text", "--resume", input.sessionId, ...args, input.prompt],
      summary: "Claude Code resume uses the official --resume session id path."
    };
  }

  if (provider === "opencode") {
    return {
      provider,
      args: interactive
        ? [input.projectPath, "--session", input.sessionId, ...args, "--prompt", input.prompt]
        : ["run", "--format", "json", "--dangerously-skip-permissions", "--dir", input.projectPath, "--session", input.sessionId, ...args, input.prompt],
      summary: "OpenCode resume uses the official --session option."
    };
  }

  if (provider === "hermes") {
    return {
      provider,
      args: interactive
        ? ["--tui", "--yolo", "--resume", input.sessionId, ...args]
        : ["chat", "--yolo", "-Q", "--resume", input.sessionId, ...args, "-q", input.prompt],
      summary: interactive
        ? "Hermes interactive resume uses the official --resume session id path; AgentChat prompt text is delivered through terminal stdin after startup."
        : "Hermes non-interactive resume uses `hermes chat -Q --resume <session_id> -q <prompt>` for the probe prompt."
    };
  }

  return {
    provider,
    args: [input.prompt],
    summary: "Custom adapter resume semantics are owned by the custom command."
  };
}

export function runProviderPreflight(input: {
  provider?: string;
  command?: string;
  runCommand?: (command: string, args: string[]) => string;
}): ProviderPreflightResult {
  const provider = normalizeProvider(input.provider);
  const logs = [`preflight provider=${provider}`];

  if (provider === "custom") {
    logs.push("preflight=ok: custom adapter owns runtime semantics");

    return {
      ok: true,
      provider,
      logs
    };
  }

  const command = resolveProviderLaunchCommand(provider, input.command);

  if (!command) {
    return {
      ok: false,
      provider,
      reason: `${provider} command is not configured.`,
      action: `Configure the ${provider} command, then run the probe again.`,
      logs: [...logs, "preflight=failed: missing-command"]
    };
  }

  logs.push(`preflight command=${command}`);

  if (basename(command) === "agc") {
    return {
      ok: false,
      provider,
      reason: "Legacy agc real-agent bridge is not a real preset provider session.",
      action: `Configure the ${provider} preset to launch its real CLI (${defaultCommandForProvider(provider) ?? provider}) instead of agc real-agent, then probe again.`,
      logs: [...logs, "preflight=failed: legacy-bridge-not-real-provider"]
    };
  }

  if (provider !== "hermes") {
    try {
      const output = input.runCommand
        ? input.runCommand(command, ["--version"])
        : execFileSync(command, ["--version"], {
            encoding: "utf8",
            timeout: 15_000,
            stdio: ["ignore", "pipe", "pipe"]
          });
      const firstLine = output.trim().split(/\r?\n/).find(Boolean);

      if (firstLine) {
        logs.push(`preflight version=${firstLine}`);
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);

      return {
        ok: false,
        provider,
        reason: `${provider} CLI did not pass the launch preflight: ${reason}`,
        action: `Run \`${command} --version\` in a terminal, fix the provider CLI installation or auth wrapper, then probe again.`,
        logs: [...logs, `preflight=failed: ${reason}`]
      };
    }

    logs.push("preflight=ok");

    return {
      ok: true,
      provider,
      logs
    };
  }

  try {
    const output = input.runCommand
      ? input.runCommand(command, ["status"])
      : execFileSync(command, ["status"], {
          encoding: "utf8",
          timeout: 15_000,
          stdio: ["ignore", "pipe", "pipe"]
        });
    const configured = hermesStatusHasInferenceCredential(output);

    if (!configured) {
      const setup = hermesSetupActionFromStatus(output);

      return {
        ok: false,
        provider,
        reason: "Hermes is installed but no usable model provider or auth credential is configured.",
        action: setup.action,
        logs: [...logs, ...setup.logs, "preflight=failed: hermes-model-provider-missing"]
      };
    }

    return {
      ok: true,
      provider,
      logs: [...logs, "preflight=ok"]
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);

    return {
      ok: false,
      provider,
      reason: `Hermes preflight failed: ${reason}`,
      action: "Run `hermes status` in a terminal and fix the reported Hermes setup issue.",
      logs: [...logs, `preflight=failed: ${reason}`]
    };
  }
}

export function hermesStatusHasInferenceCredential(output: string): boolean {
  return ["API Keys", "Auth Providers", "API-Key Providers"]
    .map((section) => extractHermesStatusSection(output, section))
    .some((section) =>
      section
        .split(/\r?\n/)
        .some((line) => /^\s{2,}\S/.test(line) && line.includes("✓"))
    );
}

function hermesSetupActionFromStatus(output: string): { action: string; logs: string[] } {
  const logs: string[] = [];
  const suggestions = new Set<string>(["`hermes setup --quick`"]);
  const observations: string[] = [];
  const model = output.match(/^\s*Model:\s*(.+)$/m)?.[1]?.trim();

  if (model) {
    logs.push(`hermes status model=${model}`);
  }

  if (/Nous Portal\s+✗[^\n]*(?:run:\s*)?`?hermes portal`?/i.test(output)) {
    suggestions.add("`hermes portal`");
    observations.push("Nous Portal is not logged in");
  }

  if (/OpenAI Codex\s+✗[^\n]*(?:run:\s*)?`?hermes model`?/i.test(output)) {
    suggestions.add("`hermes model`");
    observations.push("OpenAI Codex auth is not logged in");
  }

  if (/No Codex credentials stored\.?\s*Run\s+`?hermes auth`?/i.test(output)) {
    suggestions.add("`hermes auth`");
    observations.push("Codex credentials are missing");
  }

  if (/Anthropic\s+✗\s+\(not set\)/i.test(output)) {
    suggestions.add("`hermes model`");

    if (model?.startsWith("anthropic/")) {
      observations.push("the selected Anthropic model has no Anthropic API key");
    } else {
      observations.push("Anthropic API key is not set");
    }
  }

  if (/API-Key Providers[\s\S]*?\S+\s+✗\s+not configured/i.test(output)) {
    suggestions.add("`hermes model`");
    observations.push("no API-key provider is configured");
  }

  const suggestionText = Array.from(suggestions).join(", ");
  const observationText = observations.length > 0 ? ` Current \`hermes status\` shows: ${observations.join("; ")}.` : "";

  return {
    action: `Run ${suggestionText}, then probe Hermes again.${observationText}`,
    logs
  };
}

function ensureFlags(args: string[], flags: string[]): string[] {
  return flags.reduce((nextArgs, flag) => (nextArgs.includes(flag) ? nextArgs : [...nextArgs, flag]), [...args]);
}

function extractHermesStatusSection(output: string, sectionName: string): string {
  const escaped = sectionName.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = output.match(new RegExp(`◆ ${escaped}[\\s\\S]*?(?=\\n◆ |$)`));

  return match?.[0] ?? "";
}
