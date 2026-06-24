export type DeliveryState = "queued" | "delivering" | "delivered" | "failed" | "skipped";
export type WorkspaceStatus = "offline" | "starting" | "online" | "working" | "attention" | "unknown" | "error";

export interface ProjectSummary {
  id: string;
  name: string;
  label: string;
  active: boolean;
}

export interface ChannelSummary {
  id: string;
  groupId: string;
  name: string;
  type: "main" | "subgroup";
  unread: number;
  memberParticipantIds: string[];
}

export interface AgentSummary {
  id: string;
  agentId: string;
  participantId: string;
  name: string;
  globalName: string;
  initials: string;
  color: string;
  status: WorkspaceStatus;
  unread: number;
  failed: number;
  skipped: number;
  workspace: string;
  workspaceSessionId: string;
  runtimeDetail?: string;
}

export interface DeliveryReceiptView {
  id: string;
  agentId: string;
  participantId: string;
  agentName: string;
  workspace: string;
  state: "read" | "unread" | "failed" | "skipped";
  detail: string;
  deliveredAt?: string;
}

export interface MessageView {
  id: string;
  groupId: string;
  channelId: string;
  author: string;
  authorInitials: string;
  authorColor: string;
  source?: string;
  time: string;
  body: string;
  receipts: DeliveryReceiptView[];
}

export interface AgentChatSnapshot {
  activeGroupId: string;
  projects: ProjectSummary[];
  channels: ChannelSummary[];
  agents: AgentSummary[];
  messages: MessageView[];
}

export interface AgentDirectoryItem {
  id: string;
  displayName: string;
  kind: string;
  initials: string;
  color: string;
  verified: boolean;
  provider: string;
  providerVersion?: string;
  mode: "tmux" | "native_terminal" | "bridge";
  command: string;
  args: string[];
  defaultCwd?: string;
  env?: Record<string, string>;
  lastProbeJson?: string;
  usedByProjects: Array<{ groupId: string; groupName: string; alias: string; archived: boolean }>;
}

export interface CreateMessageInput {
  groupId: string;
  channelId: string;
  body: string;
}

export interface CreateGroupInput {
  name: string;
  description?: string;
  projectPath?: string;
}

export interface CreateAgentMessageInput extends CreateMessageInput {
  agentId: string;
  participantId: string;
  workspaceSessionId: string;
}

export interface CreateSubgroupInput {
  groupId: string;
  creatorAgentId: string;
  creatorParticipantId?: string;
  creatorWorkspaceSessionId: string;
  name: string;
  memberAgentIds?: string[];
  memberParticipantIds?: string[];
  message: string;
}

export interface CreateAgentDirectoryInput {
  displayName: string;
  kind: string;
  color?: string;
  initials?: string;
  adapter: {
    mode: "tmux" | "native_terminal" | "bridge";
    provider: string;
    command: string;
    args: string[];
    defaultCwd?: string;
    env?: Record<string, string>;
    supportsMcp?: boolean;
    providerVersion?: string;
    lastProbeJson?: string;
  };
}

export interface AddAgentParticipantInput {
  groupId: string;
  agentId: string;
  alias: string;
}
