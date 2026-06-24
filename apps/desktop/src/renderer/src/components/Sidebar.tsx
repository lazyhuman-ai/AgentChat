import { Bot, ChevronDown, Hash, MessageSquare, Plus, Trash2, Users } from "lucide-react";

import type { AgentSummary, ChannelSummary } from "../../../shared/types";
import { Avatar } from "./Avatar";

interface SidebarProps {
  agents: AgentSummary[];
  channels: ChannelSummary[];
  activeAgentId?: string;
  isDemoProject: boolean;
  projectName: string;
  selectedChannelId?: string;
  viewMode: "channel" | "workspace";
  onOpenWorkspace: (agentId: string) => void;
  onOpenAddAgent: () => void;
  onSelectChannel: (channelId: string) => void;
  onDeleteChannel: (channelId: string) => void;
}

export function Sidebar({
  activeAgentId,
  agents,
  channels,
  isDemoProject,
  onOpenWorkspace,
  onOpenAddAgent,
  onDeleteChannel,
  onSelectChannel,
  projectName,
  selectedChannelId,
  viewMode
}: SidebarProps) {
  return (
    <aside className="sidebar">
      <div className="workspace-title">
        <div>
          <strong>{projectName}</strong>
          <span>{isDemoProject ? "Demo project" : "Project group"}</span>
        </div>
        <ChevronDown size={18} />
      </div>

      <section className="sidebar-section">
        <div className="section-label">
          <Hash size={14} />
          Channels
        </div>
        {channels.map((channel) => (
          <div className="sidebar-row-shell" key={channel.id}>
            <button
              className={`sidebar-row ${channel.id === selectedChannelId ? "selected" : ""}`}
              onClick={() => onSelectChannel(channel.id)}
              type="button"
            >
              <Hash size={15} />
              <span>{channel.name}</span>
              {channel.unread ? <em>{channel.unread}</em> : null}
            </button>
            {channel.type === "subgroup" ? (
              <button
                aria-label={`Delete ${channel.name}`}
                className="row-icon-button danger"
                onClick={() => onDeleteChannel(channel.id)}
                type="button"
              >
                <Trash2 size={13} />
              </button>
            ) : null}
          </div>
        ))}
      </section>

      <section className="sidebar-section">
        <div className="section-label">
          <Bot size={14} />
          Agents
          <button aria-label="Add agent to project" className="section-icon-button" onClick={onOpenAddAgent} type="button">
            <Plus size={13} />
          </button>
        </div>
        {agents.map((agent) => (
          <button
            className={`sidebar-row agent-row ${viewMode === "workspace" && agent.id === activeAgentId ? "selected" : ""}`}
            key={agent.id}
            onClick={() => onOpenWorkspace(agent.id)}
            type="button"
          >
            <Avatar color={agent.color} label={agent.initials} size="sm" />
            <span>{agent.name}</span>
            {agent.runtimeDetail ? <em className={agent.status === "error" ? "danger" : "warning"}>{agent.status === "error" ? "error" : "warn"}</em> : null}
            {agent.failed > 0 ? <em className="danger">{agent.failed}</em> : null}
            {agent.unread > 0 && agent.failed === 0 ? <em>{agent.unread}</em> : null}
          </button>
        ))}
      </section>

      <section className="sidebar-section">
        <div className="section-label">
          <MessageSquare size={14} />
          Direct
        </div>
        <button className="sidebar-row" type="button">
          <Users size={15} />
          <span>All agent contacts</span>
        </button>
      </section>
    </aside>
  );
}
