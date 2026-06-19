import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { useEffect, useRef, useState } from "react";
import "@xterm/xterm/css/xterm.css";

interface WorkspaceTerminalProps {
  activeTerminalId: string | null;
  agentName: string | null;
}

export function WorkspaceTerminal({ activeTerminalId, agentName }: WorkspaceTerminalProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const activeTerminalIdRef = useRef<string | null>(activeTerminalId);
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

    terminalRef.current.clear();
    setStatus(activeTerminalId ? `${agentName ?? "Agent"} workspace` : "No workspace open");

    if (!activeTerminalId) {
      terminalRef.current.writeln("Open an agent workspace to attach a terminal session.");
    } else if (fitAddonRef.current) {
      fitAddonRef.current.fit();
      void window.agentchat.resizeTerminal(activeTerminalId, terminalRef.current.cols, terminalRef.current.rows);
    }
  }, [activeTerminalId, agentName]);

  return (
    <section className="terminal-card">
      <header>
        <strong>Workspace terminal</strong>
        <span>{status}</span>
      </header>
      <div className="terminal-host" ref={hostRef} />
    </section>
  );
}
