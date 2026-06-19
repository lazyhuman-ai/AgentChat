import { app, BrowserWindow, ipcMain, shell } from "electron";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";

import { openAgentChatDatabase } from "./db/database";
import { AgentChatRepository } from "./db/repository";
import { seedDevelopmentData } from "./db/seed";
import { startLocalApi } from "./localApi";
import { TerminalSessionManager } from "./terminal/sessionManager";

const isDevelopment = Boolean(process.env.ELECTRON_RENDERER_URL);
let repository: AgentChatRepository;
let localApi: FastifyInstance | undefined;
let localApiBaseUrl = "";
let mainWindow: BrowserWindow | undefined;
let terminalSessions: TerminalSessionManager;

function initializeDataStore(): void {
  const dbPath = process.env.AGENTCHAT_DB_PATH ?? join(app.getPath("userData"), "agentchat.sqlite");
  const projectPath = process.env.AGENTCHAT_PROJECT_PATH ?? app.getAppPath();
  const db = openAgentChatDatabase(dbPath);

  seedDevelopmentData(db, projectPath);
  repository = new AgentChatRepository(db);
  terminalSessions = new TerminalSessionManager(() => mainWindow);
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
    writeToWorkspace: (workspaceSessionId, batchText) => {
      terminalSessions.writeWorkspaceSession(workspaceSessionId, batchText);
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
