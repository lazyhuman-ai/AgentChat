import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const adapterConfigs = sqliteTable("adapter_configs", {
  id: text("id").primaryKey(),
  agentId: text("agent_id").notNull(),
  name: text("name"),
  mode: text("mode").notNull().default("tmux"),
  provider: text("provider").notNull().default("custom"),
  command: text("command").notNull(),
  argsJson: text("args_json").notNull().default("[]"),
  defaultCwd: text("default_cwd"),
  envJson: text("env_json"),
  providerVersion: text("provider_version"),
  lastProbeJson: text("last_probe_json"),
  lastProbedAt: integer("last_probed_at"),
  supportsMcp: integer("supports_mcp", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull()
});

export const agents = sqliteTable("agents", {
  id: text("id").primaryKey(),
  displayName: text("display_name").notNull(),
  kind: text("kind").notNull(),
  avatar: text("avatar"),
  adapterConfigId: text("adapter_config_id"),
  color: text("color").notNull(),
  initials: text("initials").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull()
});

export const groups = sqliteTable("groups", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description"),
  projectPath: text("project_path"),
  createdByUserId: text("created_by_user_id").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
  archivedAt: integer("archived_at")
});

export const groupMembers = sqliteTable(
  "group_members",
  {
    groupId: text("group_id").notNull(),
    memberType: text("member_type").notNull(),
    memberId: text("member_id").notNull(),
    role: text("role").notNull(),
    joinedAt: integer("joined_at").notNull(),
    archivedAt: integer("archived_at")
  },
  (table) => ({
    pk: uniqueIndex("group_members_unique").on(table.groupId, table.memberType, table.memberId)
  })
);

export const agentParticipants = sqliteTable(
  "agent_participants",
  {
    id: text("id").primaryKey(),
    groupId: text("group_id").notNull(),
    agentId: text("agent_id").notNull(),
    alias: text("alias").notNull(),
    initials: text("initials").notNull(),
    color: text("color").notNull(),
    createdByUserId: text("created_by_user_id").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    archivedAt: integer("archived_at")
  },
  (table) => ({
    groupIdx: index("agent_participants_group_idx").on(table.groupId),
    agentIdx: index("agent_participants_agent_idx").on(table.agentId)
  })
);

export const channels = sqliteTable(
  "channels",
  {
    id: text("id").primaryKey(),
    groupId: text("group_id").notNull(),
    type: text("type").notNull(),
    name: text("name").notNull(),
    createdByType: text("created_by_type").notNull(),
    createdById: text("created_by_id").notNull(),
    parentChannelId: text("parent_channel_id"),
    createdAt: integer("created_at").notNull(),
    archivedAt: integer("archived_at")
  },
  (table) => ({
    groupIdx: index("channels_group_idx").on(table.groupId)
  })
);

export const channelMembers = sqliteTable(
  "channel_members",
  {
    channelId: text("channel_id").notNull(),
    memberType: text("member_type").notNull(),
    memberId: text("member_id").notNull(),
    joinedAt: integer("joined_at").notNull(),
    archivedAt: integer("archived_at")
  },
  (table) => ({
    pk: uniqueIndex("channel_members_unique").on(table.channelId, table.memberType, table.memberId)
  })
);

export const workspaceSessions = sqliteTable(
  "workspace_sessions",
  {
    id: text("id").primaryKey(),
    groupId: text("group_id").notNull(),
    agentId: text("agent_id").notNull(),
    participantId: text("participant_id"),
    adapterConfigId: text("adapter_config_id").notNull(),
    cwd: text("cwd").notNull(),
    status: text("status").notNull(),
    terminalId: text("terminal_id").notNull(),
    processId: integer("process_id"),
    externalSessionId: text("external_session_id"),
    externalSessionMetaJson: text("external_session_meta_json"),
    lastStartedAt: integer("last_started_at"),
    lastSeenAt: integer("last_seen_at"),
    lastError: text("last_error"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    archivedAt: integer("archived_at")
  },
  (table) => ({
    groupAgentIdx: index("workspace_sessions_group_agent_idx").on(table.groupId, table.agentId),
    participantIdx: index("workspace_sessions_participant_idx").on(table.participantId)
  })
);

export const messages = sqliteTable(
  "messages",
  {
    id: text("id").primaryKey(),
    groupId: text("group_id").notNull(),
    channelId: text("channel_id").notNull(),
    senderType: text("sender_type").notNull(),
    senderId: text("sender_id").notNull(),
    senderParticipantId: text("sender_participant_id"),
    senderDisplayName: text("sender_display_name"),
    senderInitials: text("sender_initials"),
    senderColor: text("sender_color"),
    sourceWorkspaceSessionId: text("source_workspace_session_id"),
    body: text("body").notNull(),
    bodyFormat: text("body_format").notNull().default("plain"),
    attachmentJson: text("attachment_json"),
    replyToMessageId: text("reply_to_message_id"),
    createdAt: integer("created_at").notNull(),
    editedAt: integer("edited_at"),
    deletedAt: integer("deleted_at")
  },
  (table) => ({
    channelCreatedIdx: index("messages_channel_created_idx").on(table.channelId, table.createdAt)
  })
);

export const deliveryReceipts = sqliteTable(
  "delivery_receipts",
  {
    id: text("id").primaryKey(),
    messageId: text("message_id").notNull(),
    groupId: text("group_id").notNull(),
    channelId: text("channel_id").notNull(),
    agentId: text("agent_id").notNull(),
    participantId: text("participant_id"),
    workspaceSessionId: text("workspace_session_id").notNull(),
    status: text("status").notNull(),
    reason: text("reason"),
    attemptCount: integer("attempt_count").notNull().default(0),
    deliveredAt: integer("delivered_at"),
    failedAt: integer("failed_at"),
    skippedAt: integer("skipped_at"),
    lastError: text("last_error"),
    batchId: text("batch_id"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull()
  },
  (table) => ({
    workspaceStatusCreatedIdx: index("delivery_receipts_workspace_status_created_idx").on(
      table.workspaceSessionId,
      table.status,
      table.createdAt
    ),
    messageAgentIdx: index("delivery_receipts_message_agent_idx").on(table.messageId, table.agentId)
  })
);

export const deliveryBatches = sqliteTable("delivery_batches", {
  id: text("id").primaryKey(),
  workspaceSessionId: text("workspace_session_id").notNull(),
  groupId: text("group_id").notNull(),
  agentId: text("agent_id").notNull(),
  participantId: text("participant_id"),
  status: text("status").notNull(),
  messageCount: integer("message_count").notNull(),
  channelCount: integer("channel_count").notNull(),
  inlineBytes: integer("inline_bytes").notNull(),
  batchFilePath: text("batch_file_path"),
  error: text("error"),
  createdAt: integer("created_at").notNull(),
  deliveredAt: integer("delivered_at"),
  failedAt: integer("failed_at")
});

export const channelNotes = sqliteTable(
  "channel_notes",
  {
    id: text("id").primaryKey(),
    workspaceSessionId: text("workspace_session_id").notNull(),
    channelId: text("channel_id").notNull(),
    agentId: text("agent_id").notNull(),
    participantId: text("participant_id"),
    note: text("note").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull()
  },
  (table) => ({
    uniqueNote: uniqueIndex("channel_notes_workspace_channel_unique").on(table.workspaceSessionId, table.channelId)
  })
);

export const messageBlobs = sqliteTable("message_blobs", {
  id: text("id").primaryKey(),
  messageId: text("message_id"),
  batchId: text("batch_id"),
  kind: text("kind").notNull(),
  filePath: text("file_path").notNull(),
  mimeType: text("mime_type"),
  byteSize: integer("byte_size").notNull(),
  createdAt: integer("created_at").notNull()
});
