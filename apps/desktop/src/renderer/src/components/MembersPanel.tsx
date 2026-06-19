import { ExternalLink, Monitor, Radio } from "lucide-react";

import type { AgentSummary } from "../../../shared/types";
import { Avatar } from "./Avatar";
import { WorkspaceTerminal } from "./WorkspaceTerminal";

interface MembersPanelProps {
  activeTerminalId: string | null;
  agents: AgentSummary[];
  terminalAgentName: string | null;
  onOpenWorkspace: (agentId: string) => void;
}

export function MembersPanel({ activeTerminalId, agents, onOpenWorkspace, terminalAgentName }: MembersPanelProps) {
  return (
    <aside className="members-panel">
      <header>
        <h2>Members</h2>
        <span>4 agents</span>
      </header>

      <section className="panel-section">
        {agents.map((agent) => (
          <div className="member-card" key={agent.id}>
            <Avatar color={agent.color} label={agent.initials} />
            <div className="member-main">
              <div className="member-name">
                <strong>{agent.name}</strong>
                <span className={`status-dot ${agent.status}`} />
              </div>
              <span>{agent.workspace}</span>
              <div className="member-stats">
                <em>{agent.unread} unread</em>
                <em>{agent.failed} failed</em>
                <em>{agent.skipped} skipped</em>
              </div>
            </div>
            <button aria-label={`Open ${agent.name} workspace`} onClick={() => onOpenWorkspace(agent.id)} type="button">
              <ExternalLink size={16} />
            </button>
          </div>
        ))}
      </section>

      <section className="workspace-card">
        <div>
          <Monitor size={18} />
          <strong>Workspace model</strong>
        </div>
        <p>Each agent keeps one terminal workspace per parent project group.</p>
      </section>

      <section className="workspace-card muted">
        <div>
          <Radio size={18} />
          <strong>Delivery rule</strong>
        </div>
        <p>Read means the message reached terminal stdin. It does not mean the agent acted.</p>
      </section>

      <WorkspaceTerminal activeTerminalId={activeTerminalId} agentName={terminalAgentName} />
    </aside>
  );
}
