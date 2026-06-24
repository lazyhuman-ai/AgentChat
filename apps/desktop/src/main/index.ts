import { app, BrowserWindow, ipcMain, shell } from "electron";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";

import { openAgentChatDatabase } from "./db/database";
import { AgentChatRepository } from "./db/repository";
import { seedDevelopmentData } from "./db/seed";
import { startLocalApi } from "./localApi";
import { TerminalSessionManager } from "./terminal/sessionManager";
import { applyWorkspaceRuntimeEvent, recordWorkspaceRuntimeError } from "./workspaceRuntimeState";

const isDevelopment = Boolean(process.env.ELECTRON_RENDERER_URL);
let repository: AgentChatRepository;
let localApi: FastifyInstance | undefined;
let localApiBaseUrl = "";
let mainWindow: BrowserWindow | undefined;
let terminalSessions: TerminalSessionManager;

function sendSnapshotChanged(groupId: string): void {
  mainWindow?.webContents.send("agentchat:snapshot:changed", repository.getSnapshot(groupId));
}

function initializeDataStore(): void {
  const dbPath = process.env.AGENTCHAT_DB_PATH ?? join(app.getPath("userData"), "agentchat.sqlite");
  const projectPath = process.env.AGENTCHAT_PROJECT_PATH ?? app.getAppPath();
  const db = openAgentChatDatabase(dbPath);

  seedDevelopmentData(db, projectPath);
  repository = new AgentChatRepository(db);
  terminalSessions = new TerminalSessionManager(() => mainWindow, undefined, (event) => {
    applyWorkspaceRuntimeEvent(repository, sendSnapshotChanged, event);
  });
}

function registerIpcHandlers(): void {
  ipcMain.handle("agentchat:getApiBaseUrl", () => localApiBaseUrl);
  ipcMain.handle("agentchat:workspace:open", (_event, agentId: string, groupId?: string) => {
    const launchInfo = repository.getWorkspaceLaunchInfo(agentId, groupId);

    if (!launchInfo) {
      throw new Error(`Workspace launch info not found for agent: ${agentId}`);
    }

    return terminalSessions.openWorkspace({
      ...launchInfo,
      apiBaseUrl: localApiBaseUrl,
      authToken: `local-token-${launchInfo.workspaceSessionId}`
    });
  });
  ipcMain.handle("agentchat:workspace:restart", (_event, agentId: string, groupId?: string) => {
    const launchInfo = repository.getWorkspaceLaunchInfo(agentId, groupId);

    if (!launchInfo) {
      throw new Error(`Workspace launch info not found for agent: ${agentId}`);
    }

    const result = terminalSessions.restartWorkspace({
      ...launchInfo,
      apiBaseUrl: localApiBaseUrl,
      authToken: `local-token-${launchInfo.workspaceSessionId}`
    });
    const recoveryHistory = repository.buildWorkspaceRecoveryHistory(launchInfo.workspaceSessionId);

    setTimeout(() => {
      try {
        terminalSessions.writeWorkspaceSession(
          launchInfo.workspaceSessionId,
          `\n${recoveryHistory}\n`
        );
      } catch (error) {
        const message = `AgentChat recovery history injection failed: ${
          error instanceof Error ? error.message : "unknown error"
        }`;

        mainWindow?.webContents.send("agentchat:terminal:data", {
          terminalId: result.terminalId,
          data: `\r\n${message}\r\n`
        });
        recordWorkspaceRuntimeError(repository, sendSnapshotChanged, launchInfo.workspaceSessionId, message);
      }
    }, 1_000);

    return result;
  });
  ipcMain.handle("agentchat:terminal:write", (_event, terminalId: string, data: string) => {
    terminalSessions.write(terminalId, data);
  });
  ipcMain.handle("agentchat:terminal:resize", (_event, terminalId: string, cols: number, rows: number) => {
    terminalSessions.resize(terminalId, cols, rows);
  });
}

function createMainWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 1040,
    minHeight: 680,
    show: false,
    title: "AgentChat",
    backgroundColor: "#111827",
    webPreferences: {
      preload: join(__dirname, "../preload/index.mjs"),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.once("ready-to-show", () => {
    mainWindow?.show();
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: "deny" };
  });

  if (isDevelopment && process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void mainWindow.loadFile(join(__dirname, "../renderer/index.html"));
  }
}

void app.whenReady().then(async () => {
  initializeDataStore();
  const startedApi = await startLocalApi(repository, {
    readyDeliveryDelayMs: 5_000,
    writeToWorkspace: (workspaceSessionId, batchText) => {
      terminalSessions.writeWorkspaceSession(workspaceSessionId, batchText);
    },
    onSnapshotChanged: (snapshot) => {
      mainWindow?.webContents.send("agentchat:snapshot:changed", snapshot);
    }
  });
  localApi = startedApi.app;
  localApiBaseUrl = startedApi.baseUrl;
  registerIpcHandlers();
  createMainWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("before-quit", () => {
  terminalSessions?.dispose();
  void localApi?.close();
});
