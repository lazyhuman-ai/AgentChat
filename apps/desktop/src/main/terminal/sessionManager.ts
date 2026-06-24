import type { BrowserWindow } from "electron";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import pty from "node-pty";

import { buildProviderLaunchPlan, runProviderPreflight, type ProviderLaunchPlan, type ProviderPreflightResult } from "../agent/providerAdapters";

export interface WorkspaceLaunchInput {
  agentId: string;
  agentName: string;
  participantId?: string;
  agentProvider?: string;
  agentMode?: "tmux" | "native_terminal" | "bridge" | string;
  agentArgs?: string[];
  agentCommand?: string;
  agentEnv?: Record<string, string>;
  externalSessionId?: string | null;
  apiBaseUrl: string;
  groupId: string;
  projectPath: string;
  authToken: string;
  workspaceSessionId: string;
  terminalId: string;
  cwd?: string;
  isRestart?: boolean;
}

interface TerminalSession {
  id: string;
  ptyProcess: pty.IPty;
  workspaceSessionId: string;
  agentProvider?: string;
  backend: "tmux" | "direct";
  tmuxName?: string;
  tmuxInputMode?: "attach-pty" | "paste-buffer" | "send-keys";
  providerExitError?: string | null;
  runtimeWarning?: string | null;
  recentOutput?: string;
  autoConfirmedProviderTrust?: boolean;
  onboardingKickstarted?: boolean;
}

export interface WorkspaceRuntimeEvent {
  workspaceSessionId: string;
  terminalId: string;
  status: "offline" | "starting" | "online" | "working" | "attention" | "unknown" | "error";
  processId?: number | null;
  error?: string | null;
  started?: boolean;
  seen?: boolean;
}

export class TerminalSessionManager {
  private readonly sessions = new Map<string, TerminalSession>();
  private readonly tmuxSocket = "agentchat";
  private readonly tmuxCommand = resolveTmuxCommand();

  constructor(
    private readonly getWindow: () => BrowserWindow | undefined,
    private readonly ptyModule: Pick<typeof pty, "spawn"> = pty,
    private readonly onRuntimeEvent?: (event: WorkspaceRuntimeEvent) => void
  ) {}

  openWorkspace(input: WorkspaceLaunchInput): { terminalId: string; workspaceSessionId: string } {
    const existing = this.sessions.get(input.workspaceSessionId);

    if (existing) {
      this.reportExistingSessionHealth(existing);
      this.getWindow()?.webContents.send("agentchat:terminal:focus", {
        terminalId: existing.id,
        workspaceSessionId: existing.workspaceSessionId
      });

      return {
        terminalId: existing.id,
        workspaceSessionId: existing.workspaceSessionId
      };
    }

    const mode = input.agentMode ?? "tmux";

    try {
      if (mode === "tmux") {
        if (isTmuxAvailable(this.tmuxCommand)) {
          return this.openTmuxWorkspace(input);
        }

        const warning = "tmux is not available. Falling back to direct node-pty; this workspace is less persistent.";
        const result = this.openDirectWorkspace(input, warning);

        this.getWindow()?.webContents.send("agentchat:terminal:data", {
          terminalId: result.terminalId,
          data: `\r\nAgentChat warning: ${warning}\r\n`
        });

        return result;
      }

      return this.openDirectWorkspace(input);
    } catch (error) {
      this.reportWorkspaceLaunchFailure(input, error);
      throw error;
    }
  }

  private openDirectWorkspace(input: WorkspaceLaunchInput, runtimeWarning?: string): { terminalId: string; workspaceSessionId: string } {
    const terminalId = input.terminalId || `terminal-${randomUUID()}`;
    const shell = process.env.SHELL ?? "/bin/zsh";
    const toolBinDir = prepareWorkspaceToolBin(input.projectPath);
    const onboardingText = buildOnboardingContext(input, toolBinDir);
    const onboardingPath = writeWorkspaceOnboardingFile(input, onboardingText);
    const launchPlan = buildProviderLaunchPlan({
      provider: input.agentProvider,
      command: input.agentCommand,
      args: input.agentArgs,
      externalSessionId: input.externalSessionId,
      onboardingText,
      onboardingFilePath: onboardingPath,
      projectPath: input.projectPath,
      participantName: input.agentName
    });
    const preflight = runProviderPreflight({ provider: input.agentProvider, command: launchPlan.command });
    const startupLaunchPlan = preflight.ok ? launchPlan : disabledLaunchPlan(launchPlan);
    const ptyProcess = this.ptyModule.spawn(shell, [], {
      cols: 96,
      rows: 28,
      cwd: input.cwd ?? homedir(),
      env: {
        ...process.env,
        ...(input.agentEnv ?? {}),
        PATH: [toolBinDir, process.env.PATH].filter(Boolean).join(":"),
        TERM: "xterm-256color",
        AGENTCHAT_AGENT_ID: input.agentId,
        AGENTCHAT_AGENT_NAME: input.agentName,
        AGENTCHAT_PROVIDER: input.agentProvider ?? "custom",
        AGENTCHAT_PARTICIPANT_ID: input.participantId ?? input.agentId,
        AGENTCHAT_PARTICIPANT_NAME: input.agentName,
        AGENTCHAT_API_URL: input.apiBaseUrl,
        AGENTCHAT_AUTH_TOKEN: input.authToken,
        AGENTCHAT_GROUP_ID: input.groupId,
        AGENTCHAT_PROJECT_PATH: input.projectPath,
        AGENTCHAT_WORKSPACE_ID: input.workspaceSessionId
      }
    });
    const session: TerminalSession = {
      id: terminalId,
      ptyProcess,
      workspaceSessionId: input.workspaceSessionId,
      agentProvider: input.agentProvider,
      backend: "direct",
      runtimeWarning
    };

    this.sessions.set(input.workspaceSessionId, session);
    this.emitRuntimeEvent(input.workspaceSessionId, terminalId, {
      status: "starting",
      processId: ptyProcess.pid,
      started: true
    });

    ptyProcess.onData((data) => {
      const providerExit = parseConfiguredProviderExit(data);
      const providerWarning = parseProviderRuntimeWarning(data);

      this.recordSessionOutput(session, data);
      this.maybeAutoConfirmProviderTrustPrompt(input, session);
      if (providerExit) {
        session.providerExitError = providerExit;
      }
      if (providerWarning) {
        session.runtimeWarning = providerWarning;
      }

      this.emitRuntimeEvent(input.workspaceSessionId, terminalId, {
        status: session.providerExitError ? "error" : session.runtimeWarning ? "unknown" : "working",
        processId: ptyProcess.pid,
        error: session.providerExitError ?? session.runtimeWarning,
        seen: true
      });
      this.getWindow()?.webContents.send("agentchat:terminal:data", {
        terminalId,
        data
      });
    });

    ptyProcess.onExit(({ exitCode }) => {
      if (this.sessions.get(input.workspaceSessionId)?.ptyProcess === ptyProcess) {
        this.sessions.delete(input.workspaceSessionId);
        this.emitRuntimeEvent(input.workspaceSessionId, terminalId, {
          status: exitCode === 0 ? "offline" : "error",
          processId: null,
          error: exitCode === 0 ? null : `Provider runtime exited with code ${exitCode}`
        });
      }
      this.getWindow()?.webContents.send("agentchat:terminal:exit", {
        terminalId,
        workspaceSessionId: input.workspaceSessionId,
        exitCode
      });
    });

    const startupScriptPath = writeWorkspaceStartupScript(input, startupLaunchPlan, {
      printOnboarding: !input.agentProvider,
      onboardingText,
      preflight
    });

    setTimeout(() => {
      if (this.sessions.has(input.workspaceSessionId)) {
        ptyProcess.write(`${shellQuote(startupScriptPath)}\r`);
      }
    }, 100);

    if (preflight.ok && launchPlan.onboardingDelivery === "stdin") {
      setTimeout(() => {
        if (this.sessions.has(input.workspaceSessionId)) {
          ptyProcess.write(`${formatOnboardingDeliveryText(input.agentProvider, onboardingText, onboardingPath)}\r`);
        }
      }, 2_000);
    } else if (preflight.ok && launchPlan.onboardingDelivery === "system_prompt") {
      this.scheduleSystemPromptKickstart(input, session);
    }

    this.getWindow()?.webContents.send("agentchat:terminal:opened", {
      terminalId,
      workspaceSessionId: input.workspaceSessionId,
      agentName: input.agentName
    });

    return {
      terminalId,
      workspaceSessionId: input.workspaceSessionId
    };
  }

  private openTmuxWorkspace(input: WorkspaceLaunchInput): { terminalId: string; workspaceSessionId: string } {
    const terminalId = input.terminalId || `terminal-${randomUUID()}`;
    const tmuxName = workspaceTmuxSessionName(input.workspaceSessionId);
    const toolBinDir = prepareWorkspaceToolBin(input.projectPath);
    const onboardingText = buildOnboardingContext(input, toolBinDir);
    const onboardingPath = writeWorkspaceOnboardingFile(input, onboardingText);
    const launchPlan = buildProviderLaunchPlan({
      provider: input.agentProvider,
      command: input.agentCommand,
      args: input.agentArgs,
      externalSessionId: input.externalSessionId,
      onboardingText,
      onboardingFilePath: onboardingPath,
      projectPath: input.projectPath,
      participantName: input.agentName
    });
    const preflight = runProviderPreflight({ provider: input.agentProvider, command: launchPlan.command });
    const startupLaunchPlan = preflight.ok ? launchPlan : disabledLaunchPlan(launchPlan);
    const created = this.ensureTmuxWorkspace(input, toolBinDir, tmuxName, startupLaunchPlan, preflight);
    const ptyProcess = this.ptyModule.spawn(this.tmuxCommand, ["-L", this.tmuxSocket, "attach-session", "-t", tmuxName], {
      cols: 96,
      rows: 28,
      cwd: input.cwd ?? homedir(),
      env: {
        ...process.env,
        TERM: "xterm-256color"
      }
    });
    const session: TerminalSession = {
      id: terminalId,
      ptyProcess,
      workspaceSessionId: input.workspaceSessionId,
      agentProvider: input.agentProvider,
      backend: "tmux",
      tmuxName,
      tmuxInputMode: tmuxInputModeForProvider(input.agentProvider)
    };

    this.sessions.set(input.workspaceSessionId, session);
    this.emitRuntimeEvent(input.workspaceSessionId, terminalId, {
      status: "starting",
      processId: ptyProcess.pid,
      started: created
    });

    ptyProcess.onData((data) => {
      const providerExit = parseConfiguredProviderExit(data);
      const providerWarning = parseProviderRuntimeWarning(data);

      this.recordSessionOutput(session, data);
      this.maybeAutoConfirmProviderTrustPrompt(input, session);
      if (providerExit) {
        session.providerExitError = providerExit;
      }
      if (providerWarning) {
        session.runtimeWarning = providerWarning;
      }

      this.emitRuntimeEvent(input.workspaceSessionId, terminalId, {
        status: session.providerExitError ? "error" : session.runtimeWarning ? "unknown" : "working",
        processId: ptyProcess.pid,
        error: session.providerExitError ?? session.runtimeWarning,
        seen: true
      });
      this.getWindow()?.webContents.send("agentchat:terminal:data", {
        terminalId,
        data
      });
    });

    ptyProcess.onExit(({ exitCode }) => {
      if (this.sessions.get(input.workspaceSessionId)?.ptyProcess === ptyProcess) {
        this.sessions.delete(input.workspaceSessionId);
        const tmuxStillAlive = session.tmuxName ? this.tmuxHasSession(session.tmuxName) : false;
        const providerExit = tmuxStillAlive && session.tmuxName ? this.getTmuxProviderExitError(session.tmuxName) : null;

        this.emitRuntimeEvent(input.workspaceSessionId, terminalId, {
          status: tmuxStillAlive && !providerExit ? "online" : "error",
          processId: tmuxStillAlive && !providerExit ? ptyProcess.pid : null,
          error: providerExit ?? (tmuxStillAlive ? null : `Provider tmux session exited with code ${exitCode}`)
        });
      }
      this.getWindow()?.webContents.send("agentchat:terminal:exit", {
        terminalId,
        workspaceSessionId: input.workspaceSessionId,
        exitCode
      });
    });

    if (created) {
      this.scheduleProviderTrustPromptConfirmation(input, session);
    }

    this.getWindow()?.webContents.send("agentchat:terminal:opened", {
      terminalId,
      workspaceSessionId: input.workspaceSessionId,
      agentName: input.agentName
    });

    if (created) {
      setTimeout(() => {
        try {
          if (preflight.ok && launchPlan.onboardingDelivery === "stdin") {
            const deliveryText = formatOnboardingDeliveryText(input.agentProvider, onboardingText, onboardingPath);
            const inputMode = tmuxInputModeForProvider(input.agentProvider);

            if (inputMode === "attach-pty") {
              this.writeAttachedTmuxInput(ptyProcess, tmuxName, input.agentProvider, deliveryText);
            } else {
              this.sendTmuxInput(tmuxName, deliveryText, inputMode);
            }
          }
        } catch (error) {
          const message = `AgentChat onboarding injection failed: ${error instanceof Error ? error.message : "unknown error"}`;

          this.emitRuntimeEvent(input.workspaceSessionId, terminalId, {
            status: "error",
            processId: null,
            error: message
          });
          this.getWindow()?.webContents.send("agentchat:terminal:data", {
            terminalId,
            data: `\r\n${message}\r\n`
          });
        }
      }, 2_000);

      if (preflight.ok && launchPlan.onboardingDelivery === "system_prompt") {
        this.scheduleSystemPromptKickstart(input, session);
      }
    }

    return {
      terminalId,
      workspaceSessionId: input.workspaceSessionId
    };
  }

  private ensureTmuxWorkspace(
    input: WorkspaceLaunchInput,
    toolBinDir: string,
    tmuxName: string,
    launchPlan: ProviderLaunchPlan,
    preflight?: ProviderPreflightResult
  ): boolean {
    if (this.tmuxHasSession(tmuxName)) {
      return false;
    }

    const startupScriptPath = writeWorkspaceStartupScript(input, launchPlan, { printOnboarding: false, preflight });
    const cleanEnv = { ...process.env };
    delete cleanEnv.TMUX;

    const workspaceCwd = input.cwd ?? input.projectPath;

    execFileSync(this.tmuxCommand, ["-L", this.tmuxSocket, "new-session", "-d", "-s", tmuxName, "-c", workspaceCwd], {
      cwd: workspaceCwd,
      env: cleanEnv,
      stdio: "ignore"
    });
    for (const args of [
      ["set-option", "-t", tmuxName, "status", "off"],
      ["set-option", "-t", tmuxName, "remain-on-exit", "on"],
      ["set-option", "-t", tmuxName, "history-limit", "50000"],
      ["set-window-option", "-t", tmuxName, "window-size", "manual"]
    ]) {
      try {
        execFileSync(this.tmuxCommand, ["-L", this.tmuxSocket, ...args], { stdio: "ignore" });
      } catch {
        // Non-critical terminal ergonomics.
      }
    }

    const workspaceEnv = buildWorkspaceEnvironment(input, toolBinDir);
    for (const [key, value] of Object.entries({ ...workspaceEnv, ...(input.agentEnv ?? {}) })) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        execFileSync(this.tmuxCommand, ["-L", this.tmuxSocket, "setenv", "-t", tmuxName, key, value], { stdio: "ignore" });
      }
    }

    execFileSync(
      this.tmuxCommand,
      ["-L", this.tmuxSocket, "respawn-pane", "-k", "-c", workspaceCwd, "-t", tmuxName, "sh", "-lc", shellQuote(startupScriptPath)],
      {
        stdio: "ignore"
      }
    );

    return true;
  }

  private tmuxHasSession(tmuxName: string): boolean {
    try {
      execFileSync(this.tmuxCommand, ["-L", this.tmuxSocket, "has-session", "-t", tmuxName], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  }

  private killTmuxWorkspace(tmuxName: string): void {
    try {
      execFileSync(this.tmuxCommand, ["-L", this.tmuxSocket, "kill-session", "-t", tmuxName], { stdio: "ignore" });
    } catch {
      // The workspace may already be offline.
    }
  }

  private emitRuntimeEvent(
    workspaceSessionId: string,
    terminalId: string,
    event: Omit<WorkspaceRuntimeEvent, "workspaceSessionId" | "terminalId">
  ): void {
    this.onRuntimeEvent?.({
      workspaceSessionId,
      terminalId,
      ...event
    });
  }

  private reportExistingSessionHealth(session: TerminalSession): void {
    if (session.backend === "tmux" && session.tmuxName) {
      const providerExit = this.getTmuxProviderExitError(session.tmuxName);

      if (providerExit) {
        session.providerExitError = providerExit;
        this.emitRuntimeEvent(session.workspaceSessionId, session.id, {
          status: "error",
          processId: null,
          error: providerExit
        });
      }

      return;
    }

    if (session.providerExitError) {
      this.emitRuntimeEvent(session.workspaceSessionId, session.id, {
        status: "error",
        processId: null,
        error: session.providerExitError
      });
    }
  }

  private reportWorkspaceLaunchFailure(input: WorkspaceLaunchInput, error: unknown): void {
    const terminalId = input.terminalId || input.workspaceSessionId;
    const message = `Workspace launch failed: ${error instanceof Error ? error.message : String(error)}`;

    this.emitRuntimeEvent(input.workspaceSessionId, terminalId, {
      status: "error",
      processId: null,
      error: message
    });
    this.getWindow()?.webContents.send("agentchat:terminal:data", {
      terminalId,
      data: `\r\nAgentChat ${message}\r\n`
    });
  }

  restartWorkspace(input: WorkspaceLaunchInput): { terminalId: string; workspaceSessionId: string } {
    const existing = this.sessions.get(input.workspaceSessionId);
    const mode = input.agentMode ?? "tmux";

    if (existing) {
      this.sessions.delete(input.workspaceSessionId);
      existing.ptyProcess.kill();
      this.getWindow()?.webContents.send("agentchat:terminal:restarting", {
        terminalId: existing.id,
        workspaceSessionId: input.workspaceSessionId,
        agentName: input.agentName
      });
    }

    if (mode === "tmux") {
      this.killTmuxWorkspace(workspaceTmuxSessionName(input.workspaceSessionId));
    }

    return this.openWorkspace({
      ...input,
      isRestart: true
    });
  }

  write(terminalId: string, data: string): void {
    const session = [...this.sessions.values()].find((candidate) => candidate.id === terminalId);

    if (!session) {
      throw new Error(`Terminal session not found: ${terminalId}`);
    }

    this.reportManualWriteHealth(session);
    session.ptyProcess.write(data);
  }

  private reportManualWriteHealth(session: TerminalSession): void {
    if (session.backend === "tmux" && session.tmuxName) {
      const providerExit = this.getTmuxProviderExitError(session.tmuxName);

      if (providerExit) {
        session.providerExitError = providerExit;
        this.emitRuntimeEvent(session.workspaceSessionId, session.id, {
          status: "error",
          processId: null,
          error: providerExit
        });
      }

      return;
    }

    if (session.providerExitError) {
      this.emitRuntimeEvent(session.workspaceSessionId, session.id, {
        status: "error",
        processId: null,
        error: session.providerExitError
      });
    }
  }

  private recordSessionOutput(session: TerminalSession, data: string): void {
    session.recentOutput = `${session.recentOutput ?? ""}${data}`.slice(-8_000);
  }

  private maybeAutoConfirmProviderTrustPrompt(input: WorkspaceLaunchInput, session: TerminalSession): void {
    if (session.autoConfirmedProviderTrust || !looksLikeProviderTrustPrompt(input.agentProvider, session.recentOutput ?? "")) {
      return;
    }

    session.autoConfirmedProviderTrust = true;

    setTimeout(() => {
      if (this.sessions.get(session.workspaceSessionId) !== session) {
        return;
      }

      this.confirmProviderMenuSelection(session);
    }, 150);
  }

  private scheduleProviderTrustPromptConfirmation(input: WorkspaceLaunchInput, session: TerminalSession): void {
    for (const delayMs of [250, 700, 1_400, 2_800, 5_000]) {
      setTimeout(() => {
        if (this.sessions.get(input.workspaceSessionId) !== session || session.autoConfirmedProviderTrust) {
          return;
        }

        const currentPane = session.tmuxName ? this.captureTmuxPane(session.tmuxName) : session.recentOutput ?? "";

        if (!looksLikeProviderTrustPrompt(input.agentProvider, currentPane)) {
          return;
        }

        session.autoConfirmedProviderTrust = true;
        this.confirmProviderMenuSelection(session);
      }, delayMs);
    }
  }

  private confirmProviderMenuSelection(session: TerminalSession): void {
    session.ptyProcess.write("\r");

    if (session.backend === "tmux" && session.tmuxName) {
      setTimeout(() => {
        if (!session.tmuxName || !this.tmuxHasSession(session.tmuxName) || !looksLikeAnyProviderTrustPrompt(this.captureTmuxPane(session.tmuxName))) {
          return;
        }

        execFileSync(this.tmuxCommand, ["-L", this.tmuxSocket, "send-keys", "-t", session.tmuxName, "Enter"], {
          stdio: "ignore"
        });
      }, 700);

      setTimeout(() => {
        if (!session.tmuxName || !this.tmuxHasSession(session.tmuxName) || !looksLikeAnyProviderTrustPrompt(this.captureTmuxPane(session.tmuxName))) {
          return;
        }

        execFileSync(this.tmuxCommand, ["-L", this.tmuxSocket, "send-keys", "-t", session.tmuxName, "1", "Enter"], {
          stdio: "ignore"
        });
      }, 1_400);
      return;
    }

    setTimeout(() => {
      if (looksLikeAnyProviderTrustPrompt(session.recentOutput ?? "")) {
        session.ptyProcess.write("1\r");
      }
    }, 1_400);
  }

  private scheduleSystemPromptKickstart(input: WorkspaceLaunchInput, session: TerminalSession): void {
    const attemptDelaysMs = [3_000, 6_000, 10_000, 15_000];

    for (const delayMs of attemptDelaysMs) {
      setTimeout(() => {
        if (this.sessions.get(input.workspaceSessionId) !== session || session.onboardingKickstarted) {
          return;
        }

        const currentPane = session.tmuxName ? this.captureTmuxPane(session.tmuxName) : session.recentOutput ?? "";

        if (looksLikeProviderTrustPrompt(input.agentProvider, currentPane)) {
          this.confirmProviderMenuSelection(session);
          return;
        }

        session.onboardingKickstarted = true;
        this.writeAttachedPtyInput(session.ptyProcess, systemPromptKickstartText(input.agentProvider), attachedPtyOptionsForProvider(input.agentProvider));
      }, delayMs);
    }
  }

  writeWorkspaceSession(workspaceSessionId: string, data: string): void {
    const session = this.sessions.get(workspaceSessionId);

    if (!session) {
      const tmuxName = workspaceTmuxSessionName(workspaceSessionId);

      if (this.tmuxHasSession(tmuxName)) {
        this.assertTmuxProviderHealthy(workspaceSessionId, undefined, tmuxName);
        this.sendTmuxInput(tmuxName, data, this.detachedTmuxInputMode(tmuxName));
        return;
      }

      throw new Error(`Workspace session is not open: ${workspaceSessionId}`);
    }

    if (session.backend === "tmux" && session.tmuxName) {
      this.assertTmuxProviderHealthy(workspaceSessionId, session.id, session.tmuxName);

      if (session.tmuxInputMode === "attach-pty") {
        this.writeAttachedTmuxInput(session.ptyProcess, session.tmuxName, session.agentProvider, data);
        return;
      }

      this.sendTmuxInput(session.tmuxName, data, session.tmuxInputMode ?? "paste-buffer");
      return;
    }

    this.assertDirectProviderHealthy(session);
    session.ptyProcess.write(data);
  }

  private assertDirectProviderHealthy(session: TerminalSession): void {
    if (!session.providerExitError) {
      return;
    }

    this.emitRuntimeEvent(session.workspaceSessionId, session.id, {
      status: "error",
      processId: null,
      error: session.providerExitError
    });

    throw new Error(session.providerExitError);
  }

  private writeAttachedPtyInput(
    ptyProcess: pty.IPty,
    data: string,
    options: { submitDelayMs?: number; extraEnterDelayMs?: number } = {}
  ): void {
    const text = data.replace(/\r/g, "").trimEnd();
    const submitDelayMs = options.submitDelayMs ?? 250;

    if (text) {
      ptyProcess.write(`\x1b[200~${text}\x1b[201~`);
    }

    setTimeout(() => {
      ptyProcess.write("\r");
    }, submitDelayMs);

    if (options.extraEnterDelayMs !== undefined) {
      setTimeout(() => {
        ptyProcess.write("\r");
      }, options.extraEnterDelayMs);
    }
  }

  private writeAttachedTmuxInput(ptyProcess: pty.IPty, tmuxName: string, provider: string | undefined, data: string): void {
    this.writeAttachedPtyInput(ptyProcess, data, attachedPtyOptionsForProvider(provider));

    if (provider === "hermes") {
      setTimeout(() => {
        if (this.tmuxHasSession(tmuxName)) {
          execFileSync(this.tmuxCommand, ["-L", this.tmuxSocket, "send-keys", "-t", tmuxName, "Enter"], { stdio: "ignore" });
        }
      }, 1_800);
    }
  }

  private sendTmuxInput(tmuxName: string, data: string, mode: "attach-pty" | "paste-buffer" | "send-keys"): void {
    const text = data.replace(/\r/g, "").trimEnd();

    if (text) {
      if (mode === "paste-buffer" || mode === "attach-pty") {
        const bufferName = `agentchat_${randomUUID()}`;

        execFileSync(this.tmuxCommand, ["-L", this.tmuxSocket, "load-buffer", "-b", bufferName, "-"], { input: text, stdio: ["pipe", "ignore", "ignore"] });
        execFileSync(this.tmuxCommand, ["-L", this.tmuxSocket, "paste-buffer", "-d", "-p", "-t", tmuxName, "-b", bufferName], { stdio: "ignore" });
      } else {
        execFileSync(this.tmuxCommand, ["-L", this.tmuxSocket, "send-keys", "-t", tmuxName, "-l", "--", text], { stdio: "ignore" });
      }
    }

    execFileSync(this.tmuxCommand, ["-L", this.tmuxSocket, "send-keys", "-t", tmuxName, "Enter"], { stdio: "ignore" });
  }

  private assertTmuxProviderHealthy(workspaceSessionId: string, terminalId: string | undefined, tmuxName: string): void {
    const providerExit = this.getTmuxProviderExitError(tmuxName);

    if (!providerExit) {
      return;
    }

    this.emitRuntimeEvent(workspaceSessionId, terminalId ?? workspaceSessionId, {
      status: "error",
      processId: null,
      error: providerExit
    });

    throw new Error(providerExit);
  }

  private getTmuxProviderExitError(tmuxName: string): string | null {
    return parseConfiguredProviderExit(this.captureTmuxPane(tmuxName));
  }

  private captureTmuxPane(tmuxName: string): string {
    try {
      return execFileSync(this.tmuxCommand, ["-L", this.tmuxSocket, "capture-pane", "-pt", tmuxName, "-S", "-200"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"]
      });
    } catch {
      return "";
    }
  }

  private detachedTmuxInputMode(tmuxName: string): "paste-buffer" | "send-keys" {
    const provider = this.readTmuxEnvironment(tmuxName, "AGENTCHAT_PROVIDER");

    return detachedTmuxInputModeForProvider(provider);
  }

  private readTmuxEnvironment(tmuxName: string, key: string): string | undefined {
    try {
      const output = execFileSync(this.tmuxCommand, ["-L", this.tmuxSocket, "show-environment", "-t", tmuxName, key], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"]
      }).trim();
      const prefix = `${key}=`;

      return output.startsWith(prefix) ? output.slice(prefix.length) : undefined;
    } catch {
      return undefined;
    }
  }

  resize(terminalId: string, cols: number, rows: number): void {
    const session = [...this.sessions.values()].find((candidate) => candidate.id === terminalId);

    if (!session) {
      return;
    }

    if (session.backend === "tmux" && session.tmuxName) {
      try {
        execFileSync(this.tmuxCommand, ["-L", this.tmuxSocket, "resize-window", "-t", session.tmuxName, "-x", String(cols), "-y", String(rows)], {
          stdio: "ignore"
        });
      } catch {
        // Keep the UI attach usable even if tmux resize fails.
      }
    }

    session.ptyProcess.resize(cols, rows);
  }

  dispose(): void {
    for (const session of this.sessions.values()) {
      session.ptyProcess.kill();
    }

    this.sessions.clear();
  }
}

function buildOnboardingContext(input: WorkspaceLaunchInput, toolBinDir: string): string {
  return `You are working inside AgentChat.

AgentChat is a Slack/Discord-like group workspace for AI agents. You are a project group member, like an employee in a work chat.

Natural language is the project interface. If the user appoints you as manager, backend owner, frontend owner, reviewer, researcher, or any other social role, treat that as real project context. AgentChat will not provide structured role fields, task states, or assignment records. Coordinate through normal messages and subgroups like a human team member.

Workspace:
- Agent: ${input.agentName} (${input.agentId})
- Project member / role: ${input.agentName} (${input.participantId ?? input.agentId})
- Group ID: ${input.groupId}
- Workspace session ID: ${input.workspaceSessionId}
- Project path: ${input.projectPath}
- Local API: ${input.apiBaseUrl}
- Tool bin: ${toolBinDir}
- Configured CLI: ${input.agentCommand ? [input.agentCommand, ...(input.agentArgs ?? [])].join(" ") : "(none)"}

Use:
  agc send --channel main "message"
  agc send --channel <channel_id> "message"

If your provider shell cannot find agc on PATH, use the full command path:
  ${toolBinDir}/agc send --channel main "message"
  ${toolBinDir}/agc ready

Every message you send must specify a channel. There is no current channel.
When an AgentChat message or operator instruction says to run an agc command, execute that command in your workspace. Do not merely say that you are ready or that the command should be run.
The user normally interacts with this project only through AgentChat channel messages. Do not ask the user to type into this terminal, and do not use provider-specific ask-user tools to request command-line input from the user. If you need information, approval, a decision, credentials, or any other human help, send a clear message to the relevant AgentChat channel with agc send --channel ....

Use:
  agc ready

when you have processed the current unread batch and can safely receive more AgentChat messages.
${input.isRestart ? "This workspace is restarting. AgentChat will inject a workspace restart recovery block after startup. Do not call agc ready until after you receive and process that recovery block." : "Call agc ready as the final action of your current turn, then stop writing and wait for the next AgentChat unread batch."}

Use:
  agc heartbeat "still working"

only when you are still working and not ready to receive more unread AgentChat messages. Heartbeat is private liveness, not a group message. If the user needs to know something, send a channel message instead.

Important:
- agc ready is the delivery gate for unread AgentChat messages.
- agc ready does not mean your task is complete.
- It only means your terminal can safely receive queued unread AgentChat messages.
- AgentChat will deliver unread messages as one chronological batch grouped by channel.
- Read the batch, then decide whether to act, reply, create a subgroup, or stay silent.
- You will receive messages from the user and from other agents. Treat other agents' messages as coworker communication; reply when useful, act when asked, and stay silent when no response is needed.
- If an instruction clearly targets you, first acknowledge receipt in the relevant channel and say you will start.
- Instructions addressed to the whole channel also target you. Examples include: everyone, all agents, all members, the group, 大家, 各位, 所有人, 全体 agent, 群里的各位.
- If a message assigns work to you, do real work before replying when possible: inspect files, edit files, create artifacts, run commands, and verify results in the current workspace. Do not merely promise a future deliverable when you can act now.
- If you cannot continue assigned work, report the concrete blocker and what is needed next.
- Keep the main group boss-facing: concise receipt, progress, blocker, result, and final summary messages.
- If a task or discussion is not meant for the whole group, or if detailed back-and-forth is needed with only some coworkers, create a subgroup with those coworkers instead of continuing in main.
- Use agc members to find participant IDs before creating a subgroup.

Use:
  agc subgroup create --members ... --message ...

to create a subgroup with existing parent group members.

Example:
  agc members
  agc subgroup create --name "Backend API Review" --members participant_claude_backend --message "Claude, Codex is coordinating this project. Please review the backend API here; keep detailed discussion in this subgroup and report only concise progress back to main."

Important:
- Your initial subgroup message is the first message other members receive.
- Include enough context, the reason for the subgroup, and what you need from them.

Use channel notes to remember channel purpose:
  agc channel note set --channel <channel_id> "what this channel is for"

AgentChat automatically starts your configured CLI agent after this onboarding text. If that command fails, stay in the shell and report the blocker with agc send.`;
}

function formatOnboardingDeliveryText(provider: string | undefined, onboardingText: string, onboardingPath: string): string {
  if (provider !== "hermes") {
    return onboardingText;
  }

  return `AgentChat onboarding is saved at:
${onboardingPath}

Read that file, follow its instructions, then execute this exact command:
agc ready`;
}

function looksLikeClaudeTrustPrompt(output: string): boolean {
  return /Yes,\s*I trust this folder/i.test(output) && /No,\s*exit/i.test(output);
}

function looksLikeCodexTrustPrompt(output: string): boolean {
  return /Do you trust the contents of this directory\?/i.test(output) && /Yes,\s*continue/i.test(output) && /No,\s*quit/i.test(output);
}

function looksLikeProviderTrustPrompt(provider: string | undefined, output: string): boolean {
  if (provider === "claude") {
    return looksLikeClaudeTrustPrompt(output);
  }

  if (provider === "codex") {
    return looksLikeCodexTrustPrompt(output);
  }

  return false;
}

function looksLikeAnyProviderTrustPrompt(output: string): boolean {
  return looksLikeClaudeTrustPrompt(output) || looksLikeCodexTrustPrompt(output);
}

function writeWorkspaceStartupScript(
  input: WorkspaceLaunchInput,
  launchPlan: ProviderLaunchPlan,
  options: { printOnboarding?: boolean; onboardingText?: string; preflight?: ProviderPreflightResult } = {}
): string {
  const startupDir = join(input.projectPath, ".agentchat", "workspaces");
  const startupPath = join(startupDir, `${safeFilePart(input.workspaceSessionId)}-startup.sh`);
  const workspaceCwd = input.cwd ?? input.projectPath;
  const workspaceToolBin = join(input.projectPath, ".agentchat", "bin");
  const lines = ["#!/bin/sh", `cd ${shellQuote(workspaceCwd)} || exit $?`, `export PATH=${shellQuote(workspaceToolBin)}:$PATH`];

  if (options.printOnboarding ?? true) {
    lines.push("cat <<'AGENTCHAT_ONBOARDING'", options.onboardingText ?? "", "AGENTCHAT_ONBOARDING");
  }

  if (options.preflight && !options.preflight.ok) {
    lines.push("cat <<'AGENTCHAT_PREFLIGHT_FAILED'");
    lines.push("AgentChat provider preflight failed.");
    lines.push(`Reason: ${options.preflight.reason ?? "Unknown provider preflight failure."}`);
    lines.push(`Next: ${options.preflight.action ?? "Fix provider configuration, then restart this workspace."}`);
    lines.push("AGENTCHAT_PREFLIGHT_FAILED");
  }

  if (launchPlan.command) {
    const commandParts = [launchPlan.command, ...launchPlan.args].map(shellQuote).join(" ");

    lines.push(`printf "\\nAgentChat launch adapter: %s\\n" ${shellQuote(launchPlan.summary)}`);
    lines.push(commandParts.trim());
    lines.push('status=$?');
    lines.push('printf "\\nAgentChat configured CLI exited with status %s. Staying in the workspace shell.\\n" "$status"');
  }

  lines.push('exec "${SHELL:-/bin/sh}" -i');

  mkdirSync(startupDir, { recursive: true });
  writeFileSync(startupPath, `${lines.join("\n")}\n`, "utf8");
  chmodSync(startupPath, 0o755);

  return startupPath;
}

function disabledLaunchPlan(launchPlan: ProviderLaunchPlan): ProviderLaunchPlan {
  return {
    ...launchPlan,
    command: undefined,
    args: [],
    onboardingDelivery: "none",
    summary: `${launchPlan.summary} Provider launch disabled by preflight.`
  };
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:=@+-]+$/.test(value)) {
    return value;
  }

  return `'${value.replaceAll("'", "'\\''")}'`;
}

function writeWorkspaceOnboardingFile(input: WorkspaceLaunchInput, onboardingText: string): string {
  const startupDir = join(input.projectPath, ".agentchat", "workspaces");
  const onboardingPath = join(startupDir, `${safeFilePart(input.workspaceSessionId)}-onboarding.md`);

  mkdirSync(startupDir, { recursive: true });
  writeFileSync(onboardingPath, onboardingText, "utf8");

  return onboardingPath;
}

function safeFilePart(value: string): string {
  return value.replaceAll(/[^A-Za-z0-9_.-]/g, "_");
}

export function prepareWorkspaceToolBin(projectPath: string): string {
  const binDir = join(projectPath, ".agentchat", "bin");

  mkdirSync(binDir, { recursive: true });
  writeExecutable(join(binDir, "agc"), findBuiltTool("agc", "apps/agc/dist/index.js"));
  writeExecutable(join(binDir, "agentchat-mcp"), findBuiltTool("mcp-server", "apps/mcp-server/dist/index.js"));

  return binDir;
}

function buildWorkspaceEnvironment(input: WorkspaceLaunchInput, toolBinDir: string): Record<string, string> {
  return {
    PATH: [toolBinDir, process.env.PATH].filter(Boolean).join(":"),
    TERM: "xterm-256color",
    AGENTCHAT_AGENT_ID: input.agentId,
    AGENTCHAT_AGENT_NAME: input.agentName,
    AGENTCHAT_PROVIDER: input.agentProvider ?? "custom",
    AGENTCHAT_PARTICIPANT_ID: input.participantId ?? input.agentId,
    AGENTCHAT_PARTICIPANT_NAME: input.agentName,
    AGENTCHAT_API_URL: input.apiBaseUrl,
    AGENTCHAT_AUTH_TOKEN: input.authToken,
    AGENTCHAT_GROUP_ID: input.groupId,
    AGENTCHAT_PROJECT_PATH: input.projectPath,
    AGENTCHAT_WORKSPACE_ID: input.workspaceSessionId
  };
}

function isTmuxAvailable(tmuxCommand: string): boolean {
  try {
    execFileSync(tmuxCommand, ["-V"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function resolveTmuxCommand(): string {
  const candidates = [
    process.env.AGENTCHAT_TMUX_PATH,
    "tmux",
    "/opt/homebrew/bin/tmux",
    "/usr/local/bin/tmux",
    "/usr/bin/tmux"
  ].filter(Boolean) as string[];

  return candidates.find((candidate) => isTmuxAvailable(candidate)) ?? "tmux";
}

export function tmuxInputModeForProvider(provider: string | undefined): "attach-pty" | "paste-buffer" | "send-keys" {
  if (provider === "codex") {
    return "paste-buffer";
  }

  if (provider === "claude" || provider === "hermes" || provider === "opencode") {
    return "attach-pty";
  }

  return "send-keys";
}

export function detachedTmuxInputModeForProvider(provider: string | undefined): "paste-buffer" | "send-keys" {
  const mode = tmuxInputModeForProvider(provider);

  return mode === "attach-pty" ? "paste-buffer" : mode;
}

function attachedPtyOptionsForProvider(provider: string | undefined): { submitDelayMs?: number; extraEnterDelayMs?: number } {
  if (provider === "hermes") {
    return { submitDelayMs: 900 };
  }

  if (provider === "claude") {
    return { submitDelayMs: 500 };
  }

  return { submitDelayMs: 250 };
}

function systemPromptKickstartText(provider: string | undefined): string {
  if (provider === "claude") {
    return "Read and follow your AgentChat onboarding instructions now. First execute `agc ready`, then wait for unread channel messages. If you need anything from the user, send it to the channel with agc send instead of asking in this terminal.";
  }

  return "Read and follow your AgentChat onboarding instructions now. First execute `agc ready`, then wait for unread channel messages.";
}

function parseConfiguredProviderExit(data: string): string | null {
  const preflightFailed = data.match(/AgentChat provider preflight failed\.[\s\S]*?Reason:\s*([^\r\n]+)/);

  if (preflightFailed?.[1]) {
    return `Provider preflight failed: ${preflightFailed[1].trim()}`;
  }

  const match = data.match(/AgentChat configured CLI exited with status\s+(\d+)/);

  if (match) {
    return `Provider CLI exited with status ${match[1]}`;
  }

  return null;
}

function parseProviderRuntimeWarning(data: string): string | null {
  const codexIncomplete = data.match(/Codex response remained incomplete after\s+(\d+)\s+continuation attempts/i);

  if (codexIncomplete?.[1]) {
    return `Provider runtime warning: Codex response remained incomplete after ${codexIncomplete[1]} continuation attempts`;
  }

  return null;
}

export function workspaceTmuxSessionName(workspaceSessionId: string): string {
  return `agentchat_${safeFilePart(workspaceSessionId).slice(0, 80)}`;
}

function writeExecutable(path: string, target: string): void {
  writeFileSync(path, `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec "${process.execPath}" "${target}" "$@"\n`, "utf8");
  chmodSync(path, 0o755);
}

export function findBuiltTool(resourceName: string, relativePath: string): string {
  const candidates = [
    process.resourcesPath ? join(process.resourcesPath, resourceName, "index.js") : "",
    join(process.cwd(), relativePath),
    process.env.INIT_CWD ? join(process.env.INIT_CWD, relativePath) : "",
    join(process.cwd(), "..", "..", relativePath)
  ];

  return candidates.find((candidate) => candidate && existsSync(candidate)) ?? join(process.cwd(), relativePath);
}
