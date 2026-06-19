export type DeliveryState = "queued" | "delivering" | "delivered" | "failed" | "skipped";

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
}

export interface AgentSummary {
  id: string;
  name: string;
  initials: string;
  color: string;
  status: "offline" | "starting" | "online" | "unknown" | "error";
  unread: number;
  failed: number;
  skipped: number;
  workspace: string;
}

export interface DeliveryReceiptView {
  id: string;
  agentId: string;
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
  workspaceSessionId: string;
}

export interface CreateSubgroupInput {
  groupId: string;
  creatorAgentId: string;
  creatorWorkspaceSessionId: string;
  name: string;
  memberAgentIds: string[];
  message: string;
}
