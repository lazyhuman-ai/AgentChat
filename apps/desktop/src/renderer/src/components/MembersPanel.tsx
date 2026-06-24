import { ExternalLink, Monitor, Radio, UserMinus, UserPlus } from "lucide-react";

import type { AgentSummary, ChannelSummary } from "../../../shared/types";
import { Avatar } from "./Avatar";

interface MembersPanelProps {
  agents: AgentSummary[];
  selectedChannel?: ChannelSummary;
  onOpenWorkspace: (agentId: string) => void;
  onRemoveAgentFromProject: (participantId: string) => void;
  onAddAgentToChannel: (participantId: string) => void;
  onRemoveAgentFromChannel: (participantId: string) => void;
}

export function MembersPanel({
  agents,
  onAddAgentToChannel,
  onOpenWorkspace,
  onRemoveAgentFromChannel,
  onRemoveAgentFromProject,
  selectedChannel
}: MembersPanelProps) {
  const selectedChannelMembers = new Set(selectedChannel?.memberParticipantIds ?? []);

  return (
    <aside className="members-panel">
      <header>
        <h2>Members</h2>
        <span>{agents.length} agents</span>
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
              {agent.runtimeDetail ? <span className="runtime-detail">{agent.runtimeDetail}</span> : null}
              <div className="member-stats">
                <em>{agent.unread} unread</em>
                <em>{agent.failed} failed</em>
                <em>{agent.skipped} skipped</em>
              </div>
            </div>
            <div className="member-actions">
              <button aria-label={`Open ${agent.name} workspace`} onClick={() => onOpenWorkspace(agent.id)} type="button">
                <ExternalLink size={16} />
              </button>
              <button
                aria-label={`Remove ${agent.name} from project`}
                className="danger"
                onClick={() => onRemoveAgentFromProject(agent.participantId)}
                type="button"
              >
                <UserMinus size={16} />
              </button>
            </div>
          </div>
        ))}
      </section>

      {selectedChannel?.type === "subgroup" ? (
        <section className="workspace-card channel-membership-card">
          <div>
            <UserPlus size={18} />
            <strong>Channel members</strong>
          </div>
          <div className="channel-member-list">
            {agents.map((agent) => {
              const isMember = selectedChannelMembers.has(agent.participantId);

              return (
                <div className="channel-member-row" key={agent.participantId}>
                  <span>{agent.name}</span>
                  <button
                    className={isMember ? "danger" : ""}
                    onClick={() =>
                      isMember ? onRemoveAgentFromChannel(agent.participantId) : onAddAgentToChannel(agent.participantId)
                    }
                    type="button"
                  >
                    {isMember ? <UserMinus size={15} /> : <UserPlus size={15} />}
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      ) : null}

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
    </aside>
  );
}
