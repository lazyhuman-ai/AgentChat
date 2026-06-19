import type { BrowserWindow } from "electron";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import pty from "node-pty";

export interface WorkspaceLaunchInput {
  agentId: string;
  agentName: string;
  agentArgs?: string[];
  agentCommand?: string;
  apiBaseUrl: string;
  groupId: string;
  projectPath: string;
  authToken: string;
  workspaceSessionId: string;
  terminalId: string;
  cwd?: string;
}

interface TerminalSession {
  id: string;
  ptyProcess: pty.IPty;
  workspaceSessionId: string;
}

export class TerminalSessionManager {
  private readonly sessions = new Map<string, TerminalSession>();

  constructor(private readonly getWindow: () => BrowserWindow | undefined) {}

  openWorkspace(input: WorkspaceLaunchInput): { terminalId: string; workspaceSessionId: string } {
    const existing = this.sessions.get(input.workspaceSessionId);

    if (existing) {
      this.getWindow()?.webContents.send("agentchat:terminal:focus", {
        terminalId: existing.id,
        workspaceSessionId: existing.workspaceSessionId
      });

      return {
        terminalId: existing.id,
        workspaceSessionId: existing.workspaceSessionId
      };
    }

    const terminalId = input.terminalId || `terminal-${randomUUID()}`;
    const shell = process.env.SHELL ?? "/bin/zsh";
    const toolBinDir = prepareWorkspaceToolBin(input.projectPath);
    const ptyProcess = pty.spawn(shell, [], {
      cols: 96,
      rows: 28,
      cwd: input.cwd ?? homedir(),
      env: {
        ...process.env,
        PATH: [toolBinDir, process.env.PATH].filter(Boolean).join(":"),
        TERM: "xterm-256color",
        AGENTCHAT_AGENT_ID: input.agentId,
        AGENTCHAT_AGENT_NAME: input.agentName,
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
      workspaceSessionId: input.workspaceSessionId
    };

    this.sessions.set(input.workspaceSessionId, session);

    ptyProcess.onData((data) => {
      this.getWindow()?.webContents.send("agentchat:terminal:data", {
        terminalId,
        data
      });
    });

    ptyProcess.onExit(({ exitCode }) => {
      this.sessions.delete(input.workspaceSessionId);
      this.getWindow()?.webContents.send("agentchat:terminal:exit", {
        terminalId,
        workspaceSessionId: input.workspaceSessionId,
        exitCode
      });
    });

    ptyProcess.write(`cat <<'AGENTCHAT_ONBOARDING'\n${buildOnboardingContext(input, toolBinDir)}\nAGENTCHAT_ONBOARDING\n`);

    if (input.agentCommand) {
      ptyProcess.write(`${shellQuote(input.agentCommand)} ${(input.agentArgs ?? []).map(shellQuote).join(" ")}\r`);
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

  write(terminalId: string, data: string): void {
    const session = [...this.sessions.values()].find((candidate) => candidate.id === terminalId);

    if (!session) {
      throw new Error(`Terminal session not found: ${terminalId}`);
    }

    session.ptyProcess.write(data);
  }

  writeWorkspaceSession(workspaceSessionId: string, data: string): void {
    const session = this.sessions.get(workspaceSessionId);

    if (!session) {
      throw new Error(`Workspace session is not open: ${workspaceSessionId}`);
    }

    session.ptyProcess.write(data);
  }

  resize(terminalId: string, cols: number, rows: number): void {
    const session = [...this.sessions.values()].find((candidate) => candidate.id === terminalId);

    if (!session) {
      return;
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

Workspace:
- Agent: ${input.agentName} (${input.agentId})
- Group ID: ${input.groupId}
- Workspace session ID: ${input.workspaceSessionId}
- Project path: ${input.projectPath}
- Local API: ${input.apiBaseUrl}
- Tool bin: ${toolBinDir}
- Configured CLI: ${input.agentCommand ? [input.agentCommand, ...(input.agentArgs ?? [])].join(" ") : "(none)"}

Use:
  agc send --channel main "message"
  agc send --channel <channel_id> "message"

Every message you send must specify a channel. There is no current channel.

Use:
  agc ready

when you have processed the current unread batch and can safely receive more AgentChat messages.

Important:
- agc ready is the delivery gate for unread AgentChat messages.
- agc ready does not mean your task is complete.
- It only means your terminal can safely receive queued unread AgentChat messages.
- AgentChat will deliver unread messages as one chronological batch grouped by channel.
- Read the batch, then decide whether to act, reply, create a subgroup, or stay silent.

Use:
  agc subgroup create --members ... --message ...

to create a subgroup with existing parent group members.

Important:
- Your initial subgroup message is the first message other members receive.
- Include enough context, the reason for the subgroup, and what you need from them.

Use channel notes to remember channel purpose:
  agc channel note set --channel <channel_id> "what this channel is for"

AgentChat automatically starts your configured CLI agent after this onboarding text. If that command fails, stay in the shell and report the blocker with agc send.`;
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:=@+-]+$/.test(value)) {
    return value;
  }

  return `'${value.replaceAll("'", "'\\''")}'`;
}

function prepareWorkspaceToolBin(projectPath: string): string {
  const binDir = join(projectPath, ".agentchat", "bin");

  mkdirSync(binDir, { recursive: true });
  writeExecutable(join(binDir, "agc"), findBuiltTool("agc", "apps/agc/dist/index.js"));
  writeExecutable(join(binDir, "agentchat-mcp"), findBuiltTool("mcp-server", "apps/mcp-server/dist/index.js"));

  return binDir;
}

function writeExecutable(path: string, target: string): void {
  writeFileSync(path, `#!/bin/sh\nexec "${process.execPath}" "${target}" "$@"\n`, "utf8");
  chmodSync(path, 0o755);
}

function findBuiltTool(resourceName: string, relativePath: string): string {
  const candidates = [
    process.resourcesPath ? join(process.resourcesPath, resourceName, "index.js") : "",
    join(process.cwd(), relativePath),
    process.env.INIT_CWD ? join(process.env.INIT_CWD, relativePath) : "",
    join(process.cwd(), "..", "..", relativePath)
  ];

  return candidates.find((candidate) => candidate && existsSync(candidate)) ?? join(process.cwd(), relativePath);
}
