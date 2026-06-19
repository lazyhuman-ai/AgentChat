import type { BrowserWindow } from "electron";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { TerminalSessionManager, type WorkspaceLaunchInput } from "./sessionManager";

interface TerminalEvent {
  channel: string;
  payload: unknown;
}

function commandExists(command: string): boolean {
  try {
    execFileSync("which", [command], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function createWindowRecorder() {
  const events: TerminalEvent[] = [];
  const window = {
    webContents: {
      send: (channel: string, payload: unknown) => {
        events.push({ channel, payload });
      }
    }
  } as unknown as BrowserWindow;

  return {
    events,
    window
  };
}

function createLaunchInput(projectPath: string, overrides: Partial<WorkspaceLaunchInput>): WorkspaceLaunchInput {
  return {
    agentId: "codex",
    agentName: "Codex",
    apiBaseUrl: "http://127.0.0.1:9",
    authToken: "local-token-ws-codex",
    groupId: "group-agentchat-product",
    projectPath,
    workspaceSessionId: "ws-codex",
    terminalId: "terminal-codex",
    cwd: projectPath,
    ...overrides
  };
}

async function waitForOutput(events: TerminalEvent[], pattern: RegExp, timeoutMs = 5_000): Promise<string> {
  const startedAt = Date.now();

  while (Date.now() - startedAt < timeoutMs) {
    const output = events
      .filter((event) => event.channel === "agentchat:terminal:data")
      .map((event) => {
        const payload = event.payload as { data?: string };
        return payload.data ?? "";
      })
      .join("");

    if (pattern.test(output)) {
      return output;
    }

    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  throw new Error(`Timed out waiting for terminal output: ${pattern}`);
}

describe("TerminalSessionManager", () => {
  let manager: TerminalSessionManager | undefined;
  let projectPath: string | undefined;

  afterEach(() => {
    manager?.dispose();
    manager = undefined;

    if (projectPath) {
      rmSync(projectPath, { recursive: true, force: true });
      projectPath = undefined;
    }
  });

  it("opens a workspace PTY, injects AgentChat tools, and accepts stdin writes", async () => {
    projectPath = mkdtempSync(join(tmpdir(), "agentchat-terminal-"));
    const recorder = createWindowRecorder();
    manager = new TerminalSessionManager(() => recorder.window);

    const opened = manager.openWorkspace(
      createLaunchInput(projectPath, {
        agentCommand: "cat",
        agentArgs: []
      })
    );

    expect(opened.workspaceSessionId).toBe("ws-codex");
    expect(opened.terminalId).toBe("terminal-codex");
    expect(existsSync(join(projectPath, ".agentchat", "bin", "agc"))).toBe(true);
    expect(existsSync(join(projectPath, ".agentchat", "bin", "agentchat-mcp"))).toBe(true);

    manager.writeWorkspaceSession("ws-codex", "AGENTCHAT_STDIN_SMOKE\n");

    const output = await waitForOutput(recorder.events, /AGENTCHAT_STDIN_SMOKE/);
    expect(output).toContain("You are working inside AgentChat.");
    expect(output).toContain("agc ready");
  });

  it.runIf(commandExists("codex"))("launches the configured real Codex CLI inside a workspace PTY", async () => {
    projectPath = mkdtempSync(join(tmpdir(), "agentchat-codex-"));
    const recorder = createWindowRecorder();
    manager = new TerminalSessionManager(() => recorder.window);

    manager.openWorkspace(
      createLaunchInput(projectPath, {
        agentCommand: "codex",
        agentArgs: ["--version"]
      })
    );

    await waitForOutput(recorder.events, /codex-cli|codex/i);
  });

  it.runIf(commandExists("claude"))("launches the configured real Claude Code CLI inside a workspace PTY", async () => {
    projectPath = mkdtempSync(join(tmpdir(), "agentchat-claude-"));
    const recorder = createWindowRecorder();
    manager = new TerminalSessionManager(() => recorder.window);

    manager.openWorkspace(
      createLaunchInput(projectPath, {
        agentId: "claude",
        agentName: "Claude Code",
        agentCommand: "claude",
        agentArgs: ["--version"],
        authToken: "local-token-ws-claude",
        workspaceSessionId: "ws-claude"
      })
    );

    await waitForOutput(recorder.events, /Claude Code|2\.\d+\.\d+|claude/i);
  });
});
