import { Bot, ChevronDown, Hash, MessageSquare, Users } from "lucide-react";

import type { AgentSummary, ChannelSummary } from "../../../shared/types";
import { Avatar } from "./Avatar";

interface SidebarProps {
  agents: AgentSummary[];
  channels: ChannelSummary[];
  selectedChannelId: string;
  onSelectChannel: (channelId: string) => void;
}

export function Sidebar({ agents, channels, selectedChannelId, onSelectChannel }: SidebarProps) {
  return (
    <aside className="sidebar">
      <div className="workspace-title">
        <div>
          <strong>AgentChat</strong>
          <span>Product Design</span>
        </div>
        <ChevronDown size={18} />
      </div>

      <section className="sidebar-section">
        <div className="section-label">
          <Hash size={14} />
          Channels
        </div>
        {channels.map((channel) => (
          <button
            className={`sidebar-row ${channel.id === selectedChannelId ? "selected" : ""}`}
            key={channel.id}
            onClick={() => onSelectChannel(channel.id)}
            type="button"
          >
            <Hash size={15} />
            <span>{channel.name}</span>
            {channel.unread ? <em>{channel.unread}</em> : null}
          </button>
        ))}
      </section>

      <section className="sidebar-section">
        <div className="section-label">
          <Bot size={14} />
          Agents
        </div>
        {agents.map((agent) => (
          <button className="sidebar-row agent-row" key={agent.id} type="button">
            <Avatar color={agent.color} label={agent.initials} size="sm" />
            <span>{agent.name}</span>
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
