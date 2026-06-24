import { contextBridge, ipcRenderer } from "electron";
import type { AgentChatSnapshot } from "../shared/types";

type TerminalDataHandler = (payload: { terminalId: string; data: string }) => void;
type TerminalOpenedHandler = (payload: { terminalId: string; workspaceSessionId: string; agentName: string }) => void;
type TerminalExitHandler = (payload: { terminalId: string; workspaceSessionId: string; exitCode: number }) => void;
type SnapshotChangedHandler = (payload: AgentChatSnapshot) => void;

contextBridge.exposeInMainWorld("agentchat", {
  platform: process.platform,
  versions: {
    chrome: process.versions.chrome,
    electron: process.versions.electron,
    node: process.versions.node
  },
  getApiBaseUrl: (): Promise<string> => ipcRenderer.invoke("agentchat:getApiBaseUrl"),
  openWorkspace: (agentId: string, groupId?: string): Promise<{ terminalId: string; workspaceSessionId: string }> =>
    ipcRenderer.invoke("agentchat:workspace:open", agentId, groupId),
  restartWorkspace: (agentId: string, groupId?: string): Promise<{ terminalId: string; workspaceSessionId: string }> =>
    ipcRenderer.invoke("agentchat:workspace:restart", agentId, groupId),
  writeTerminal: (terminalId: string, data: string): Promise<void> =>
    ipcRenderer.invoke("agentchat:terminal:write", terminalId, data),
  resizeTerminal: (terminalId: string, cols: number, rows: number): Promise<void> =>
    ipcRenderer.invoke("agentchat:terminal:resize", terminalId, cols, rows),
  onTerminalData: (handler: TerminalDataHandler): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: { terminalId: string; data: string }) => handler(payload);
    ipcRenderer.on("agentchat:terminal:data", listener);
    return () => ipcRenderer.off("agentchat:terminal:data", listener);
  },
  onTerminalOpened: (handler: TerminalOpenedHandler): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: { terminalId: string; workspaceSessionId: string; agentName: string }
    ) => handler(payload);
    ipcRenderer.on("agentchat:terminal:opened", listener);
    return () => ipcRenderer.off("agentchat:terminal:opened", listener);
  },
  onTerminalExit: (handler: TerminalExitHandler): (() => void) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      payload: { terminalId: string; workspaceSessionId: string; exitCode: number }
    ) => handler(payload);
    ipcRenderer.on("agentchat:terminal:exit", listener);
    return () => ipcRenderer.off("agentchat:terminal:exit", listener);
  },
  onSnapshotChanged: (handler: SnapshotChangedHandler): (() => void) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: AgentChatSnapshot) => handler(payload);
    ipcRenderer.on("agentchat:snapshot:changed", listener);
    return () => ipcRenderer.off("agentchat:snapshot:changed", listener);
  }
});
