/// <reference types="vite/client" />

import type { AgentChatSnapshot } from "../../shared/types";

declare global {
  interface Window {
    agentchat: {
      platform: string;
      versions: {
        chrome: string;
        electron: string;
        node: string;
      };
      getApiBaseUrl: () => Promise<string>;
      openWorkspace: (agentId: string, groupId?: string) => Promise<{ terminalId: string; workspaceSessionId: string }>;
      restartWorkspace: (agentId: string, groupId?: string) => Promise<{ terminalId: string; workspaceSessionId: string }>;
      writeTerminal: (terminalId: string, data: string) => Promise<void>;
      resizeTerminal: (terminalId: string, cols: number, rows: number) => Promise<void>;
      onTerminalData: (handler: (payload: { terminalId: string; data: string }) => void) => () => void;
      onTerminalOpened: (
        handler: (payload: { terminalId: string; workspaceSessionId: string; agentName: string }) => void
      ) => () => void;
      onTerminalExit: (
        handler: (payload: { terminalId: string; workspaceSessionId: string; exitCode: number }) => void
      ) => () => void;
      onSnapshotChanged: (handler: (payload: AgentChatSnapshot) => void) => () => void;
    };
  }
}

export {};
