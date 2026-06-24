import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { useEffect, useRef, useState } from "react";
import "@xterm/xterm/css/xterm.css";

import type { WorkspaceStatus } from "../../../shared/types";

interface WorkspaceTerminalProps {
  activeTerminalId: string | null;
  agentName: string | null;
  agentStatus?: WorkspaceStatus;
  onRestartWorkspace?: () => void;
  runtimeDetail?: string;
  visible: boolean;
  workspaceSessionId?: string;
}

export function formatWorkspaceIdentity(input: {
  activeTerminalId: string | null;
  workspaceSessionId?: string;
}): string {
  const parts = [
    input.workspaceSessionId ? `WorkspaceSession ${input.workspaceSessionId}` : undefined,
    input.activeTerminalId ? `Terminal ${input.activeTerminalId}` : undefined
  ].filter(Boolean);

  return [...new Set(parts)].join(" · ");
}

export function WorkspaceTerminal({
  activeTerminalId,
  agentName,
  agentStatus,
  onRestartWorkspace,
  runtimeDetail,
  workspaceSessionId,
  visible
}: WorkspaceTerminalProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const activeTerminalIdRef = useRef<string | null>(activeTerminalId);
  const terminalBuffersRef = useRef(new Map<string, string>());
  const [status, setStatus] = useState("No workspace open");

  useEffect(() => {
    activeTerminalIdRef.current = activeTerminalId;
  }, [activeTerminalId]);

  useEffect(() => {
    if (!hostRef.current || terminalRef.current) {
      return;
    }

    const terminal = new Terminal({
      cursorBlink: true,
      fontFamily: "JetBrains Mono, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
      fontSize: 12,
      rows: 12,
      theme: {
        background: "#0f172a",
        foreground: "#dbeafe",
        cursor: "#93c5fd",
        selectionBackground: "#1d4ed8"
      }
    });
    const fitAddon = new FitAddon();

    terminal.loadAddon(fitAddon);
    terminal.open(hostRef.current);
    fitAddon.fit();
    terminalRef.current = terminal;
    fitAddonRef.current = fitAddon;

    const disposeData = window.agentchat.onTerminalData(({ terminalId, data }) => {
      const currentBuffer = terminalBuffersRef.current.get(terminalId) ?? "";
      const nextBuffer = `${currentBuffer}${data}`.slice(-200_000);

      terminalBuffersRef.current.set(terminalId, nextBuffer);

      if (terminalId === activeTerminalIdRef.current) {
        terminal.write(data);
      }
    });
    const disposeExit = window.agentchat.onTerminalExit(({ terminalId, exitCode }) => {
      if (terminalId === activeTerminalIdRef.current) {
        setStatus(`Workspace exited with code ${exitCode}`);
      }
    });
    const resizeObserver = new ResizeObserver(() => {
      fitAddon.fit();
      const currentTerminalId = activeTerminalIdRef.current;

      if (currentTerminalId) {
        void window.agentchat.resizeTerminal(currentTerminalId, terminal.cols, terminal.rows);
      }
    });

    resizeObserver.observe(hostRef.current);

    const disposeTerminalData = terminal.onData((data) => {
      const currentTerminalId = activeTerminalIdRef.current;

      if (currentTerminalId) {
        void window.agentchat.writeTerminal(currentTerminalId, data);
      }
    });

    return () => {
      disposeData();
      disposeExit();
      disposeTerminalData.dispose();
      resizeObserver.disconnect();
      terminal.dispose();
      terminalRef.current = null;
      fitAddonRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!terminalRef.current) {
      return;
    }

    setStatus(activeTerminalId ? `${agentName ?? "Agent"} workspace` : "No workspace open");

    if (!activeTerminalId) {
      terminalRef.current.clear();
      terminalRef.current.writeln("Open an agent workspace to attach a terminal session.");
    } else if (fitAddonRef.current) {
      terminalRef.current.clear();
      terminalRef.current.write(terminalBuffersRef.current.get(activeTerminalId) ?? "");
      fitAddonRef.current.fit();
      void window.agentchat.resizeTerminal(activeTerminalId, terminalRef.current.cols, terminalRef.current.rows);
    }
  }, [activeTerminalId, agentName]);

  useEffect(() => {
    if (!visible || !fitAddonRef.current || !terminalRef.current || !activeTerminalId) {
      return;
    }

    fitAddonRef.current.fit();
    void window.agentchat.resizeTerminal(activeTerminalId, terminalRef.current.cols, terminalRef.current.rows);
  }, [activeTerminalId, visible]);

  return (
    <section className={`workspace-pane ${visible ? "" : "hidden"}`}>
      <header>
        <div>
          <h1>{agentName ? `${agentName} workspace` : "Workspace"}</h1>
          <p>{formatWorkspaceIdentity({ activeTerminalId, workspaceSessionId }) || status}</p>
          {runtimeDetail ? <span className="workspace-runtime-detail">{runtimeDetail}</span> : null}
        </div>
        <div className="workspace-actions">
          <span className={`workspace-status ${agentStatus === "error" ? "error" : ""}`}>{agentStatus ?? status}</span>
          <button disabled={!onRestartWorkspace} onClick={onRestartWorkspace} type="button">
            Restart
          </button>
        </div>
      </header>
      <div className="workspace-terminal-frame">
        <div className="terminal-host" ref={hostRef} />
      </div>
    </section>
  );
}
