import type { BrowserWindow } from "electron";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pty from "node-pty";
import { afterEach, describe, expect, it } from "vitest";

import {
  TerminalSessionManager,
  detachedTmuxInputModeForProvider,
  prepareWorkspaceToolBin,
  tmuxInputModeForProvider,
  type WorkspaceLaunchInput
} from "./sessionManager";

interface TerminalEvent {
  channel: string;
  payload: unknown;
}

const executeAccessMode = constants.X_OK ?? 1;

class FakePtyProcess {
  private readonly dataEmitter = new EventEmitter();
  private readonly exitEmitter = new EventEmitter();

  constructor(private readonly onWrite?: (data: string) => void) {}

  onData(handler: (data: string) => void) {
    this.dataEmitter.on("data", handler);
  }

  onExit(handler: (event: { exitCode: number }) => void) {
    this.exitEmitter.on("exit", handler);
  }

  write(data: string) {
    this.onWrite?.(data);
    this.dataEmitter.emit("data", data);
  }

  resize() {}

  kill() {
    this.exitEmitter.emit("exit", { exitCode: 0 });
  }
}

function createFakePtyModule(startupOutput = "You are working inside AgentChat.\nagc ready\n") {
  const processes: FakePtyProcess[] = [];

  return {
    processes,
    spawn: () => {
      const process = new FakePtyProcess((data) => {
        if (/startup\.sh/.test(data)) {
          process.write(startupOutput);
        }
      });

      processes.push(process);
      return process as unknown as pty.IPty;
    }
  };
}

function commandExists(command: string): boolean {
  try {
    execFileSync("which", [command], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function canSpawnPty(): boolean {
  try {
    const spawned = pty.spawn(process.env.SHELL ?? "/bin/zsh", [], {
      cols: 80,
      rows: 24,
      cwd: process.cwd(),
      env: process.env
    });

    spawned.kill();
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
    agentMode: "native_terminal",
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

function collectTerminalOutput(events: TerminalEvent[]): string {
  return events
    .filter((event) => event.channel === "agentchat:terminal:data")
    .map((event) => {
      const payload = event.payload as { data?: string };
      return payload.data ?? "";
    })
    .join("");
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

  it("keeps tmux input mode provider-aware for attached and detached delivery", () => {
    expect(tmuxInputModeForProvider("codex")).toBe("paste-buffer");
    expect(tmuxInputModeForProvider("claude")).toBe("attach-pty");
    expect(tmuxInputModeForProvider("opencode")).toBe("attach-pty");
    expect(tmuxInputModeForProvider("hermes")).toBe("paste-buffer");

    expect(detachedTmuxInputModeForProvider("codex")).toBe("paste-buffer");
    expect(detachedTmuxInputModeForProvider("claude")).toBe("paste-buffer");
    expect(detachedTmuxInputModeForProvider("opencode")).toBe("paste-buffer");
    expect(detachedTmuxInputModeForProvider("hermes")).toBe("paste-buffer");
  });

  it("opens a workspace PTY, injects AgentChat tools, and accepts stdin writes", async () => {
    projectPath = mkdtempSync(join(tmpdir(), "agentchat-terminal-"));
    const workspaceProjectPath = projectPath;
    const recorder = createWindowRecorder();
    const runtimeEvents: Array<{ status: string; error?: string | null }> = [];
    manager = new TerminalSessionManager(() => recorder.window, createFakePtyModule(), (event) => runtimeEvents.push(event));

    const opened = manager.openWorkspace(
      createLaunchInput(projectPath, {
        agentCommand: "cat",
        agentArgs: []
      })
    );

    expect(opened.workspaceSessionId).toBe("ws-codex");
    expect(opened.terminalId).toBe("terminal-codex");
    expect(existsSync(join(workspaceProjectPath, ".agentchat", "bin", "agc"))).toBe(true);
    expect(existsSync(join(workspaceProjectPath, ".agentchat", "bin", "agentchat-mcp"))).toBe(true);
    expect(() => accessSync(join(workspaceProjectPath, ".agentchat", "bin", "agc"), executeAccessMode)).not.toThrow();
    expect(() => accessSync(join(workspaceProjectPath, ".agentchat", "bin", "agentchat-mcp"), executeAccessMode)).not.toThrow();

    const onboardingOutput = await waitForOutput(recorder.events, /agc ready/);
    const onboardingFile = readFileSync(join(workspaceProjectPath, ".agentchat", "workspaces", "ws-codex-onboarding.md"), "utf8");

    expect(onboardingOutput).toContain("You are working inside AgentChat.");
    expect(onboardingFile).toContain("The user normally interacts with this project only through AgentChat channel messages.");
    expect(onboardingFile).toContain("If you need information, approval, a decision, credentials, or any other human help");
    expect(onboardingFile).toContain('agc heartbeat "still working"');
    expect(onboardingFile).toContain("If a task or discussion is not meant for the whole group");
    expect(onboardingFile).toContain("agc subgroup create --name \"Backend API Review\"");

    manager.writeWorkspaceSession("ws-codex", "AGENTCHAT_STDIN_SMOKE\n");

    const stdinOutput = await waitForOutput(recorder.events, /AGENTCHAT_STDIN_SMOKE/);
    expect(stdinOutput).toContain("AGENTCHAT_STDIN_SMOKE");
    expect(runtimeEvents.some((event) => event.status === "starting")).toBe(true);
    expect(runtimeEvents.some((event) => event.status === "working")).toBe(true);
  });

  it("creates workspace tool wrappers that execute packaged agc and MCP resources", () => {
    projectPath = mkdtempSync(join(tmpdir(), "agentchat-packaged-tools-"));
    const resourcesPath = mkdtempSync(join(tmpdir(), "agentchat-resources-"));
    const originalDescriptor = Object.getOwnPropertyDescriptor(process, "resourcesPath");

    try {
      mkdirSync(join(resourcesPath, "agc"), { recursive: true });
      mkdirSync(join(resourcesPath, "mcp-server"), { recursive: true });
      writeFileSync(join(resourcesPath, "agc", "index.js"), 'console.log("PACKAGED_AGC_OK");\n', "utf8");
      writeFileSync(join(resourcesPath, "mcp-server", "index.js"), 'console.log("PACKAGED_MCP_OK");\n', "utf8");
      Object.defineProperty(process, "resourcesPath", {
        configurable: true,
        value: resourcesPath
      });

      const binDir = prepareWorkspaceToolBin(projectPath);
      const agcOutput = execFileSync(join(binDir, "agc"), [], { encoding: "utf8" });
      const mcpOutput = execFileSync(join(binDir, "agentchat-mcp"), [], { encoding: "utf8" });

      expect(agcOutput.trim()).toBe("PACKAGED_AGC_OK");
      expect(mcpOutput.trim()).toBe("PACKAGED_MCP_OK");
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(process, "resourcesPath", originalDescriptor);
      } else {
        Reflect.deleteProperty(process, "resourcesPath");
      }

      rmSync(resourcesPath, { recursive: true, force: true });
    }
  });

  it("keeps tmux-missing fallback visible as a runtime warning", async () => {
    projectPath = mkdtempSync(join(tmpdir(), "agentchat-terminal-"));
    const originalPath = process.env.PATH;
    const recorder = createWindowRecorder();
    const runtimeEvents: Array<{ status: string; error?: string | null }> = [];
    manager = new TerminalSessionManager(() => recorder.window, createFakePtyModule(), (event) => runtimeEvents.push(event));

    try {
      process.env.PATH = mkdtempSync(join(tmpdir(), "agentchat-no-tmux-"));

      manager.openWorkspace(
        createLaunchInput(projectPath, {
          agentMode: "tmux",
          agentCommand: "cat",
          agentArgs: []
        })
      );

      const output = await waitForOutput(recorder.events, /tmux is not available/);

      expect(output).toContain("Falling back to direct node-pty");
      await waitForOutput(recorder.events, /agc ready/);
      expect(runtimeEvents.some((event) => event.status === "unknown" && event.error?.includes("tmux is not available"))).toBe(true);

      manager.writeWorkspaceSession("ws-codex", "TMUX_FALLBACK_STILL_WRITES\n");
      await waitForOutput(recorder.events, /TMUX_FALLBACK_STILL_WRITES/);
      expect(runtimeEvents.at(-1)?.error).toContain("tmux is not available");
    } finally {
      process.env.PATH = originalPath;
    }
  });

  it("reports configured provider exit as a persistent runtime error", async () => {
    projectPath = mkdtempSync(join(tmpdir(), "agentchat-terminal-"));
    const recorder = createWindowRecorder();
    const runtimeEvents: Array<{ status: string; error?: string | null }> = [];
    manager = new TerminalSessionManager(
      () => recorder.window,
      createFakePtyModule("AgentChat configured CLI exited with status 127. Staying in the workspace shell.\n"),
      (event) => runtimeEvents.push(event)
    );

    manager.openWorkspace(
      createLaunchInput(projectPath, {
        agentCommand: "missing-provider-cli",
        agentArgs: []
      })
    );

    await waitForOutput(recorder.events, /AgentChat configured CLI exited with status 127/);
    expect(() => manager?.writeWorkspaceSession("ws-codex", "SHOULD_NOT_BE_MARKED_DELIVERED\n")).toThrow("Provider CLI exited with status 127");

    manager.write("terminal-codex", "SHELL_IS_STILL_OPEN\n");
    await waitForOutput(recorder.events, /SHELL_IS_STILL_OPEN/);

    const errorEvents = runtimeEvents.filter((event) => event.status === "error");

    expect(errorEvents.at(-1)?.error).toBe("Provider CLI exited with status 127");
  });

  it("reports provider continuation exhaustion as a non-blocking runtime warning", async () => {
    projectPath = mkdtempSync(join(tmpdir(), "agentchat-terminal-"));
    const recorder = createWindowRecorder();
    const runtimeEvents: Array<{ status: string; error?: string | null }> = [];
    manager = new TerminalSessionManager(
      () => recorder.window,
      createFakePtyModule("Error: Codex response remained incomplete after 3 continuation attempts\n"),
      (event) => runtimeEvents.push(event)
    );

    manager.openWorkspace(
      createLaunchInput(projectPath, {
        agentCommand: "provider-with-continuation-exhaustion",
        agentArgs: []
      })
    );

    await waitForOutput(recorder.events, /Codex response remained incomplete after 3 continuation attempts/);
    manager.writeWorkspaceSession("ws-codex", "DELIVERY_AFTER_PROVIDER_WARNING\n");
    await waitForOutput(recorder.events, /DELIVERY_AFTER_PROVIDER_WARNING/);

    manager.write("terminal-codex", "SHELL_RECOVERY_AFTER_PROVIDER_ERROR\n");
    await waitForOutput(recorder.events, /SHELL_RECOVERY_AFTER_PROVIDER_ERROR/);

    const warningEvents = runtimeEvents.filter((event) => event.status === "unknown");

    expect(warningEvents.at(-1)?.error).toBe("Provider runtime warning: Codex response remained incomplete after 3 continuation attempts");
  });

  it("opens a diagnostic workspace and reports error when provider preflight fails", async () => {
    projectPath = mkdtempSync(join(tmpdir(), "agentchat-terminal-"));
    const recorder = createWindowRecorder();
    const runtimeEvents: Array<{ status: string; error?: string | null }> = [];
    manager = new TerminalSessionManager(() => recorder.window, undefined, (event) => runtimeEvents.push(event));

    manager.openWorkspace(
      createLaunchInput(projectPath, {
        agentProvider: "hermes",
        agentCommand: process.execPath,
        agentArgs: [],
        agentMode: "native_terminal"
      })
    );

    const output = await waitForOutput(recorder.events, /AgentChat provider preflight failed\./);

    expect(output).toContain("Run `hermes status`");
    expect(runtimeEvents.some((event) => event.status === "error" && event.error?.includes("Provider preflight failed"))).toBe(true);
  });

  it("reports workspace launch failures as visible runtime errors", () => {
    projectPath = mkdtempSync(join(tmpdir(), "agentchat-terminal-launch-failure-"));
    const workspaceProjectPath = projectPath;
    const recorder = createWindowRecorder();
    const runtimeEvents: Array<{ status: string; error?: string | null }> = [];
    manager = new TerminalSessionManager(
      () => recorder.window,
      {
        spawn: () => {
          throw new Error("pty spawn failed");
        }
      },
      (event) => runtimeEvents.push(event)
    );

    expect(() =>
      manager?.openWorkspace(
        createLaunchInput(workspaceProjectPath, {
          agentMode: "native_terminal",
          agentCommand: "cat",
          agentArgs: []
        })
      )
    ).toThrow("pty spawn failed");

    expect(runtimeEvents).toContainEqual(
      expect.objectContaining({
        status: "error",
        error: "Workspace launch failed: pty spawn failed"
      })
    );
    expect(collectTerminalOutput(recorder.events)).toContain("AgentChat Workspace launch failed: pty spawn failed");
  });

  it("does not inject normal onboarding into a diagnostic workspace after provider preflight fails", async () => {
    projectPath = mkdtempSync(join(tmpdir(), "agentchat-terminal-"));
    const recorder = createWindowRecorder();
    manager = new TerminalSessionManager(
      () => recorder.window,
      createFakePtyModule("AgentChat provider preflight failed.\nReason: test preflight failure\n")
    );

    manager.openWorkspace(
      createLaunchInput(projectPath, {
        agentProvider: "hermes",
        agentCommand: process.execPath,
        agentArgs: [],
        agentMode: "native_terminal"
      })
    );

    await waitForOutput(recorder.events, /AgentChat provider preflight failed\./);
    await new Promise((resolve) => setTimeout(resolve, 2_300));

    expect(collectTerminalOutput(recorder.events)).not.toContain("You are working inside AgentChat.");
  });

  it("restarts a workspace PTY with the same terminal binding", async () => {
    projectPath = mkdtempSync(join(tmpdir(), "agentchat-terminal-"));
    const recorder = createWindowRecorder();
    manager = new TerminalSessionManager(() => recorder.window, createFakePtyModule());

    manager.openWorkspace(
      createLaunchInput(projectPath, {
        agentCommand: "cat",
        agentArgs: []
      })
    );
    await waitForOutput(recorder.events, /agc ready/);

    const restarted = manager.restartWorkspace(
      createLaunchInput(projectPath, {
        agentCommand: "cat",
        agentArgs: []
      })
    );

    expect(restarted).toEqual({
      terminalId: "terminal-codex",
      workspaceSessionId: "ws-codex"
    });
    expect(recorder.events.some((event) => event.channel === "agentchat:terminal:restarting")).toBe(true);

    const output = await waitForOutput(recorder.events, /You are working inside AgentChat\./);
    expect(output).toContain("You are working inside AgentChat.");
    expect(readFileSync(join(projectPath, ".agentchat", "workspaces", "ws-codex-startup.sh"), "utf8")).toContain(
      "This workspace is restarting."
    );
  });

  it("reports restart launch failures on the same WorkspaceSession after killing the old runtime", async () => {
    projectPath = mkdtempSync(join(tmpdir(), "agentchat-terminal-restart-failure-"));
    const workspaceProjectPath = projectPath;
    const recorder = createWindowRecorder();
    const runtimeEvents: Array<{ workspaceSessionId: string; terminalId: string; status: string; error?: string | null }> = [];
    let spawnCount = 0;
    manager = new TerminalSessionManager(
      () => recorder.window,
      {
        spawn: () => {
          spawnCount += 1;

          if (spawnCount > 1) {
            throw new Error("restart pty spawn failed");
          }

          return createFakePtyModule().spawn();
        }
      },
      (event) => runtimeEvents.push(event)
    );

    manager.openWorkspace(
      createLaunchInput(workspaceProjectPath, {
        agentCommand: "cat",
        agentArgs: []
      })
    );
    await waitForOutput(recorder.events, /agc ready/);

    expect(() =>
      manager?.restartWorkspace(
        createLaunchInput(workspaceProjectPath, {
          agentCommand: "cat",
          agentArgs: []
        })
      )
    ).toThrow("restart pty spawn failed");

    expect(recorder.events.some((event) => event.channel === "agentchat:terminal:restarting")).toBe(true);
    expect(runtimeEvents).toContainEqual(
      expect.objectContaining({
        workspaceSessionId: "ws-codex",
        terminalId: "terminal-codex",
        status: "error",
        error: "Workspace launch failed: restart pty spawn failed"
      })
    );
    expect(collectTerminalOutput(recorder.events)).toContain("AgentChat Workspace launch failed: restart pty spawn failed");
  });

  it.runIf(commandExists("tmux") && canSpawnPty())(
    "opens a tmux workspace and delivers input without relying on the UI attach PTY",
    async () => {
      projectPath = mkdtempSync(join(tmpdir(), "agentchat-tmux-"));
      const recorder = createWindowRecorder();
      const workspaceSessionId = `ws-tmux-${Date.now()}`;
      const tmuxName = `agentchat_${workspaceSessionId}`;
      manager = new TerminalSessionManager(() => recorder.window);

      try {
        manager.openWorkspace(
          createLaunchInput(projectPath, {
            agentMode: "tmux",
            agentCommand: "cat",
            agentArgs: [],
            workspaceSessionId,
            terminalId: "terminal-tmux"
          })
        );

        await new Promise((resolve) => setTimeout(resolve, 2_500));

        manager.writeWorkspaceSession(workspaceSessionId, "AGENTCHAT_TMUX_DELIVERY_SMOKE\n");

        const deliveryOutput = await waitForOutput(recorder.events, /AGENTCHAT_TMUX_DELIVERY_SMOKE/, 8_000);
        expect(deliveryOutput).toContain("AGENTCHAT_TMUX_DELIVERY_SMOKE");
      } finally {
        try {
          execFileSync("tmux", ["-L", "agentchat", "kill-session", "-t", tmuxName], { stdio: "ignore" });
        } catch {
          // Test cleanup only.
        }
      }
    },
    15_000
  );

  it.runIf(commandExists("tmux") && canSpawnPty())(
    "detaches and reattaches a tmux workspace without killing the provider session",
    async () => {
      projectPath = mkdtempSync(join(tmpdir(), "agentchat-tmux-detach-"));
      const recorder = createWindowRecorder();
      const workspaceSessionId = `ws-tmux-detach-${Date.now()}`;
      const tmuxName = `agentchat_${workspaceSessionId}`;
      manager = new TerminalSessionManager(() => recorder.window);

      try {
        manager.openWorkspace(
          createLaunchInput(projectPath, {
            agentMode: "tmux",
            agentCommand: "cat",
            agentArgs: [],
            workspaceSessionId,
            terminalId: "terminal-tmux-detach"
          })
        );

        await new Promise((resolve) => setTimeout(resolve, 2_500));
        execFileSync("tmux", ["-L", "agentchat", "has-session", "-t", tmuxName], { stdio: "ignore" });

        manager.dispose();
        manager = undefined;

        execFileSync("tmux", ["-L", "agentchat", "has-session", "-t", tmuxName], { stdio: "ignore" });

        const reattachRecorder = createWindowRecorder();
        manager = new TerminalSessionManager(() => reattachRecorder.window);
        manager.openWorkspace(
          createLaunchInput(projectPath, {
            agentMode: "tmux",
            agentCommand: "cat",
            agentArgs: [],
            workspaceSessionId,
            terminalId: "terminal-tmux-detach"
          })
        );

        await new Promise((resolve) => setTimeout(resolve, 1_000));
        manager.writeWorkspaceSession(workspaceSessionId, "AGENTCHAT_TMUX_REATTACH_SMOKE\n");

        const output = await waitForOutput(reattachRecorder.events, /AGENTCHAT_TMUX_REATTACH_SMOKE/, 8_000);
        expect(output).toContain("AGENTCHAT_TMUX_REATTACH_SMOKE");
      } finally {
        try {
          execFileSync("tmux", ["-L", "agentchat", "kill-session", "-t", tmuxName], { stdio: "ignore" });
        } catch {
          // Test cleanup only.
        }
      }
    },
    20_000
  );

  it.runIf(commandExists("tmux") && canSpawnPty())(
    "uses tmux provider environment for detached workspace delivery",
    async () => {
      projectPath = mkdtempSync(join(tmpdir(), "agentchat-tmux-detached-provider-"));
      const recorder = createWindowRecorder();
      const workspaceSessionId = `ws-tmux-detached-provider-${Date.now()}`;
      const tmuxName = `agentchat_${workspaceSessionId}`;
      manager = new TerminalSessionManager(() => recorder.window);

      try {
        manager.openWorkspace(
          createLaunchInput(projectPath, {
            agentMode: "tmux",
            agentCommand: "cat",
            agentArgs: [],
            workspaceSessionId,
            terminalId: "terminal-tmux-detached-provider"
          })
        );

        await new Promise((resolve) => setTimeout(resolve, 2_500));
        execFileSync("tmux", ["-L", "agentchat", "setenv", "-t", tmuxName, "AGENTCHAT_PROVIDER", "hermes"], { stdio: "ignore" });
        expect(
          execFileSync("tmux", ["-L", "agentchat", "show-environment", "-t", tmuxName, "AGENTCHAT_PROVIDER"], { encoding: "utf8" }).trim()
        ).toBe("AGENTCHAT_PROVIDER=hermes");

        manager.dispose();
        manager = undefined;

        const detachedRecorder = createWindowRecorder();
        manager = new TerminalSessionManager(() => detachedRecorder.window);
        manager.writeWorkspaceSession(workspaceSessionId, "-AGENTCHAT_DETACHED_PROVIDER_MODE_SMOKE\n");

        await new Promise((resolve) => setTimeout(resolve, 500));
        const output = execFileSync("tmux", ["-L", "agentchat", "capture-pane", "-pt", tmuxName, "-S", "-100"], { encoding: "utf8" });

        expect(output).toContain("-AGENTCHAT_DETACHED_PROVIDER_MODE_SMOKE");
      } finally {
        try {
          execFileSync("tmux", ["-L", "agentchat", "kill-session", "-t", tmuxName], { stdio: "ignore" });
        } catch {
          // Test cleanup only.
        }
      }
    },
    15_000
  );

  it.runIf(commandExists("tmux") && canSpawnPty())(
    "fails delivery writes when a tmux provider has exited back to the shell",
    async () => {
      projectPath = mkdtempSync(join(tmpdir(), "agentchat-tmux-exited-"));
      const recorder = createWindowRecorder();
      const runtimeEvents: Array<{ status: string; error?: string | null }> = [];
      const workspaceSessionId = `ws-tmux-exited-${Date.now()}`;
      const tmuxName = `agentchat_${workspaceSessionId}`;
      manager = new TerminalSessionManager(() => recorder.window, undefined, (event) => runtimeEvents.push(event));

      try {
        manager.openWorkspace(
          createLaunchInput(projectPath, {
            agentMode: "tmux",
            agentCommand: "sh",
            agentArgs: ["-lc", "exit 7"],
            workspaceSessionId,
            terminalId: "terminal-tmux-exited"
          })
        );

        await waitForOutput(recorder.events, /AgentChat configured CLI exited with status 7/, 8_000);

        expect(() => manager?.writeWorkspaceSession(workspaceSessionId, "SHOULD_NOT_BE_MARKED_DELIVERED\n")).toThrow(
          "Provider CLI exited with status 7"
        );
        expect(runtimeEvents.some((event) => event.status === "error" && event.error === "Provider CLI exited with status 7")).toBe(true);
      } finally {
        try {
          execFileSync("tmux", ["-L", "agentchat", "kill-session", "-t", tmuxName], { stdio: "ignore" });
        } catch {
          // Test cleanup only.
        }
      }
    },
    15_000
  );

  it.runIf(commandExists("tmux") && canSpawnPty())(
    "reports a visible runtime error when focusing a tmux workspace whose provider already exited",
    async () => {
      projectPath = mkdtempSync(join(tmpdir(), "agentchat-tmux-focus-exited-"));
      const recorder = createWindowRecorder();
      const runtimeEvents: Array<{ status: string; error?: string | null }> = [];
      const workspaceSessionId = `ws-tmux-focus-exited-${Date.now()}`;
      const tmuxName = `agentchat_${workspaceSessionId}`;
      manager = new TerminalSessionManager(() => recorder.window, undefined, (event) => runtimeEvents.push(event));

      try {
        const input = createLaunchInput(projectPath, {
          agentMode: "tmux",
          agentCommand: "sh",
          agentArgs: ["-lc", "exit 13"],
          workspaceSessionId,
          terminalId: "terminal-tmux-focus-exited"
        });

        manager.openWorkspace(input);
        await waitForOutput(recorder.events, /AgentChat configured CLI exited with status 13/, 8_000);

        runtimeEvents.length = 0;
        manager.openWorkspace(input);

        expect(runtimeEvents).toContainEqual(
          expect.objectContaining({
            status: "error",
            error: "Provider CLI exited with status 13"
          })
        );
      } finally {
        try {
          execFileSync("tmux", ["-L", "agentchat", "kill-session", "-t", tmuxName], { stdio: "ignore" });
        } catch {
          // Test cleanup only.
        }
      }
    },
    15_000
  );

  it.runIf(commandExists("tmux") && canSpawnPty())(
    "keeps manual tmux input available while marking an exited provider unhealthy",
    async () => {
      projectPath = mkdtempSync(join(tmpdir(), "agentchat-tmux-manual-exited-"));
      const recorder = createWindowRecorder();
      const runtimeEvents: Array<{ status: string; error?: string | null }> = [];
      const workspaceSessionId = `ws-tmux-manual-exited-${Date.now()}`;
      const tmuxName = `agentchat_${workspaceSessionId}`;
      manager = new TerminalSessionManager(() => recorder.window, undefined, (event) => runtimeEvents.push(event));

      try {
        manager.openWorkspace(
          createLaunchInput(projectPath, {
            agentMode: "tmux",
            agentCommand: "sh",
            agentArgs: ["-lc", "exit 17"],
            workspaceSessionId,
            terminalId: "terminal-tmux-manual-exited"
          })
        );

        await waitForOutput(recorder.events, /AgentChat configured CLI exited with status 17/, 8_000);
        runtimeEvents.length = 0;

        manager.write("terminal-tmux-manual-exited", "printf MANUAL_RECOVERY_STILL_AVAILABLE\\n\r");
        await waitForOutput(recorder.events, /MANUAL_RECOVERY_STILL_AVAILABLE/, 8_000);

        expect(runtimeEvents).toContainEqual(
          expect.objectContaining({
            status: "error",
            error: "Provider CLI exited with status 17"
          })
        );
      } finally {
        try {
          execFileSync("tmux", ["-L", "agentchat", "kill-session", "-t", tmuxName], { stdio: "ignore" });
        } catch {
          // Test cleanup only.
        }
      }
    },
    15_000
  );

  it.runIf(commandExists("tmux") && canSpawnPty())(
    "reports runtime error when detached tmux delivery finds an exited provider",
    async () => {
      projectPath = mkdtempSync(join(tmpdir(), "agentchat-tmux-detached-exited-"));
      const recorder = createWindowRecorder();
      const workspaceSessionId = `ws-tmux-detached-exited-${Date.now()}`;
      const tmuxName = `agentchat_${workspaceSessionId}`;
      manager = new TerminalSessionManager(() => recorder.window);

      try {
        manager.openWorkspace(
          createLaunchInput(projectPath, {
            agentMode: "tmux",
            agentCommand: "sh",
            agentArgs: ["-lc", "exit 9"],
            workspaceSessionId,
            terminalId: "terminal-tmux-detached-exited"
          })
        );

        await waitForOutput(recorder.events, /AgentChat configured CLI exited with status 9/, 8_000);

        manager.dispose();
        manager = undefined;

        execFileSync("tmux", ["-L", "agentchat", "has-session", "-t", tmuxName], { stdio: "ignore" });

        const detachedRuntimeEvents: Array<{ workspaceSessionId: string; terminalId: string; status: string; error?: string | null }> = [];
        manager = new TerminalSessionManager(() => undefined, undefined, (event) => detachedRuntimeEvents.push(event));

        expect(() => manager?.writeWorkspaceSession(workspaceSessionId, "SHOULD_FAIL_WITHOUT_ATTACH\n")).toThrow(
          "Provider CLI exited with status 9"
        );
        expect(detachedRuntimeEvents).toContainEqual(
          expect.objectContaining({
            workspaceSessionId,
            terminalId: workspaceSessionId,
            status: "error",
            error: "Provider CLI exited with status 9"
          })
        );
      } finally {
        try {
          execFileSync("tmux", ["-L", "agentchat", "kill-session", "-t", tmuxName], { stdio: "ignore" });
        } catch {
          // Test cleanup only.
        }
      }
    },
    15_000
  );

  it.runIf(commandExists("tmux") && canSpawnPty())(
    "keeps AgentChat env and tools available inside a tmux provider terminal",
    async () => {
      projectPath = mkdtempSync(join(tmpdir(), "agentchat-tmux-env-"));
      const recorder = createWindowRecorder();
      const workspaceSessionId = `ws-tmux-env-${Date.now()}`;
      const tmuxName = `agentchat_${workspaceSessionId}`;
      manager = new TerminalSessionManager(() => recorder.window);

      try {
        manager.openWorkspace(
          createLaunchInput(projectPath, {
            agentMode: "tmux",
            agentCommand: "sh",
            agentArgs: [
              "-lc",
              [
                'printf "ENV:%s:%s:%s\\n" "$AGENTCHAT_WORKSPACE_ID" "$AGENTCHAT_GROUP_ID" "$AGENTCHAT_PARTICIPANT_ID"',
                'printf "TOOLS_OK:%s:%s\\n" "$(command -v agc >/dev/null && echo agc)" "$(command -v agentchat-mcp >/dev/null && echo mcp)"',
                "cat"
              ].join("; "),
            ],
            participantId: "participant-codex",
            workspaceSessionId,
            terminalId: "terminal-tmux-env"
          })
        );

        await waitForOutput(recorder.events, /ENV:/, 8_000).catch((error) => {
          throw new Error(`${error instanceof Error ? error.message : String(error)}\n${collectTerminalOutput(recorder.events)}`);
        });
        const output = collectTerminalOutput(recorder.events);

        expect(output).toContain(`ENV:${workspaceSessionId}:group-agentchat-product:participant-codex`);
        expect(output).toContain("TOOLS_OK:agc:mcp");

        manager.writeWorkspaceSession(workspaceSessionId, "AGENTCHAT_MANUAL_INPUT_AFTER_ENV_SMOKE\n");
        const manualOutput = await waitForOutput(recorder.events, /AGENTCHAT_MANUAL_INPUT_AFTER_ENV_SMOKE/, 8_000);

        expect(manualOutput).toContain("AGENTCHAT_MANUAL_INPUT_AFTER_ENV_SMOKE");
      } finally {
        try {
          execFileSync("tmux", ["-L", "agentchat", "kill-session", "-t", tmuxName], { stdio: "ignore" });
        } catch {
          // Test cleanup only.
        }
      }
    },
    15_000
  );

  it.runIf(commandExists("tmux") && canSpawnPty())(
    "submits Hermes tmux input that starts with a hyphen without a leading newline",
    async () => {
      projectPath = mkdtempSync(join(tmpdir(), "agentchat-tmux-hermes-input-"));
      const recorder = createWindowRecorder();
      const workspaceSessionId = `ws-tmux-hermes-input-${Date.now()}`;
      const tmuxName = `agentchat_${workspaceSessionId}`;
      manager = new TerminalSessionManager(() => recorder.window);

      try {
        manager.openWorkspace(
          createLaunchInput(projectPath, {
            agentMode: "tmux",
            agentCommand: "cat",
            agentArgs: [],
            workspaceSessionId,
            terminalId: "terminal-tmux-hermes-input"
          })
        );

        await waitForOutput(recorder.events, /AgentChat launch adapter/, 8_000);
        manager.writeWorkspaceSession(workspaceSessionId, "--- AgentChat unread batch ---\nHermes input smoke\n");
        await waitForOutput(recorder.events, /Hermes input smoke/, 8_000);

        const output = collectTerminalOutput(recorder.events);
        const unreadBatchIndex = output.indexOf("--- AgentChat unread batch ---");

        expect(unreadBatchIndex).toBeGreaterThanOrEqual(0);
        expect(output).toContain("Hermes input smoke");
        expect(output.slice(Math.max(0, unreadBatchIndex - 4), unreadBatchIndex)).not.toContain("\r\n\r\n");
      } finally {
        try {
          execFileSync("tmux", ["-L", "agentchat", "kill-session", "-t", tmuxName], { stdio: "ignore" });
        } catch {
          // Test cleanup only.
        }
      }
    },
    15_000
  );

  it.runIf(commandExists("codex") && canSpawnPty())("launches the configured real Codex CLI inside a workspace PTY", async () => {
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

  it.runIf(commandExists("claude") && canSpawnPty())("launches the configured real Claude Code CLI inside a workspace PTY", async () => {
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
