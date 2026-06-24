import { describe, expect, it } from "vitest";

import { findProviderExecutable, runProviderPreflight, type PresetProvider } from "./agent/providerAdapters";

const liveEnabled = process.env.AGENTCHAT_LIVE_PROVIDER_PREFLIGHT === "1";
const requestedProviders = parseProviders(process.env.AGENTCHAT_LIVE_PROVIDERS);
const providerDisplayName: Record<PresetProvider, string> = {
  codex: "Codex",
  claude: "Claude Code",
  hermes: "Hermes",
  opencode: "OpenCode"
};

function parseProviders(value: string | undefined): PresetProvider[] {
  if (!value?.trim()) {
    return ["codex", "claude", "hermes", "opencode"];
  }

  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => {
      if (item === "codex" || item === "claude" || item === "hermes" || item === "opencode") {
        return item;
      }

      throw new Error(`Unsupported AGENTCHAT_LIVE_PROVIDERS item: ${item}`);
    });
}

describe("real provider preflight", () => {
  it.skipIf(!liveEnabled)("verifies installed preset CLIs can start real provider sessions", () => {
    const failures: string[] = [];

    for (const provider of requestedProviders) {
      try {
        const command = findProviderExecutable(provider);
        const preflight = runProviderPreflight({ provider, command });

        if (!preflight.ok) {
          failures.push(
            [
              `${providerDisplayName[provider]} preflight failed.`,
              `Command: ${command}`,
              `Reason: ${preflight.reason ?? "unknown"}`,
              `Next: ${preflight.action ?? `Run ${command} --version and fix the provider setup.`}`,
              ...preflight.logs
            ].join("\n")
          );
        }
      } catch (error) {
        failures.push(
          [
            `${providerDisplayName[provider]} executable was not found.`,
            `Reason: ${error instanceof Error ? error.message : String(error)}`,
            `Next: install or configure the ${provider} CLI, then rerun the provider preflight.`
          ].join("\n")
        );
      }
    }

    expect(failures.join("\n\n")).toBe("");
  });
});
