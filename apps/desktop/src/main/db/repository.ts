import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type {
  AddAgentParticipantInput,
  AgentChatSnapshot,
  CreateAgentDirectoryInput,
  CreateAgentMessageInput,
  CreateGroupInput,
  CreateMessageInput,
  CreateSubgroupInput,
  DeliveryReceiptView,
  MessageView,
  WorkspaceStatus
} from "../../shared/types";
import type { AgentChatDb } from "./database";
import {
  agentParticipants,
  adapterConfigs,
  agents,
  channelNotes,
  channelMembers,
  channels,
  deliveryBatches,
  deliveryReceipts,
  groupMembers,
  groups,
  messageBlobs,
  messages,
  workspaceSessions
} from "./schema";

const userId = "user-local";
const allowedSessionStatuses = new Set(["offline", "starting", "online", "working", "attention", "unknown", "error"]);
const defaultAttentionTimeoutMs = 10 * 60 * 1000;
const maxBatchMessages = 20;
const longMessageInlineChars = 4_000;
const longBatchInlineChars = 4_000;

function slugifyPathSegment(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "project"
  );
}

function defaultProjectPath(name: string, groupId: string): string {
  const root = process.env.AGENTCHAT_PROJECTS_DIR?.trim() || join(homedir(), "AgentChat Workspaces");

  return join(root, `${slugifyPathSegment(name)}-${groupId.slice(-8)}`);
}

function parseJsonArray(value: string | null | undefined): string[] {
  if (!value) {
    return [];
  }

  try {
    const parsed = JSON.parse(value) as unknown;

    return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
  } catch {
    return [];
  }
}

function isLegacyRealAgentBridgeCommand(command: string, args: string[]): boolean {
  const commandName = command.trim().split(/[\\/]/).at(-1);

  return commandName === "agc" && args[0] === "real-agent";
}

function validateSavedProbe(input: CreateAgentDirectoryInput, probe: Record<string, unknown> | undefined): void {
  assertStoredProbeVerified(input.adapter.provider, input.adapter.command, input.adapter.args, probe);
}

function isStoredProbeVerified(provider: string, command: string, args: string[], probe: Record<string, unknown> | undefined): boolean {
  try {
    assertStoredProbeVerified(provider, command, args, probe);
    return true;
  } catch {
    return false;
  }
}

function assertStoredProbeVerified(provider: string, command: string, args: string[], probe: Record<string, unknown> | undefined): void {
  if (!probe?.ok) {
    throw new Error("Probe must succeed before saving an agent");
  }

  if (probe.provider !== provider) {
    throw new Error("Agent probe does not match the saved provider");
  }

  if (probe.command !== command) {
    throw new Error("Agent probe command does not match the saved command");
  }

  const probeArgs = Array.isArray(probe.args) ? probe.args.map((item) => String(item)) : undefined;

  if (!probeArgs || JSON.stringify(probeArgs) !== JSON.stringify(args)) {
    throw new Error("Agent probe args do not match the saved args");
  }

  const preflight = probe.preflight as { ok?: unknown } | undefined;

  if (preflight?.ok !== true) {
    throw new Error("Agent probe must include a successful preflight check");
  }

  if (provider === "custom") {
    return;
  }

  const resume = probe.resume as { ok?: unknown } | undefined;

  if (resume?.ok !== true) {
    throw new Error("Preset provider probe must include successful preflight and same-session resume checks");
  }
}

function parseJsonObject(value: string | null | undefined): Record<string, string> | undefined {
  if (!value) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(value) as unknown;

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }

    return Object.fromEntries(Object.entries(parsed).map(([key, item]) => [key, String(item)]));
  } catch {
    return undefined;
  }
}

function makeInitials(name: string): string {
  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => part.at(0))
    .join("")
    .slice(0, 2)
    .toUpperCase();

  return initials || "AG";
}

function pickColor(seed: string): string {
  const colors = ["#2563eb", "#7c3aed", "#0891b2", "#ca8a04", "#dc2626", "#16a34a", "#db2777", "#4f46e5"];
  let hash = 0;

  for (const char of seed) {
    hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  }

  return colors[hash % colors.length];
}

function formatTime(value: number | null): string | undefined {
  if (!value) {
    return undefined;
  }

  return new Intl.DateTimeFormat("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).format(new Date(value));
}

function mapReceiptState(status: string): DeliveryReceiptView["state"] {
  if (status === "delivered") {
    return "read";
  }

  if (status === "failed") {
    return "failed";
  }

  if (status === "skipped") {
    return "skipped";
  }

  return "unread";
}

function mapSessionStatus(status: string | undefined): WorkspaceStatus {
  if (status && allowedSessionStatuses.has(status)) {
    return status as WorkspaceStatus;
  }

  return "offline";
}

function formatDuration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));

  return `${minutes} min`;
}

function formatQueuedReceiptDetail(
  receipt: typeof deliveryReceipts.$inferSelect,
  session: typeof workspaceSessions.$inferSelect | undefined
): string {
  if (!session) {
    return receipt.reason ?? "workspace session unavailable";
  }

  if (session.status === "attention") {
    return session.lastError ?? "attention required; open workspace";
  }

  if (session.status === "working" || session.status === "starting") {
    return "working; waiting for agc ready";
  }

  if (session.status === "error") {
    return session.lastError ?? "workspace unavailable";
  }

  if (session.status === "offline") {
    return "workspace offline";
  }

  return receipt.reason ?? "waiting for agc ready";
}

export class AgentChatRepository {
  constructor(private readonly db: AgentChatDb) {}

  getGroup(groupId: string) {
    return this.db.select().from(groups).where(eq(groups.id, groupId)).get();
  }

  getChannels(groupId: string) {
    const group = this.getGroup(groupId);

    if (!group || group.archivedAt) {
      return [];
    }

    return this.getSnapshot(groupId).channels.filter((channel) => channel.groupId === groupId);
  }

  getChannelsForWorkspace(workspaceSessionId: string) {
    const session = this.getWorkspaceSession(workspaceSessionId);

    if (!session) {
      throw new Error(`Workspace session not found: ${workspaceSessionId}`);
    }

    if (session.archivedAt) {
      throw new Error(`Workspace session archived: ${workspaceSessionId}`);
    }

    const participantId = session.participantId ?? session.agentId;
    const visibleChannelIds = new Set(
      this.db
        .select()
        .from(channelMembers)
        .where(and(eq(channelMembers.memberType, "participant"), eq(channelMembers.memberId, participantId)))
        .all()
        .filter((member) => !member.archivedAt)
        .map((member) => member.channelId)
    );

    return this.getSnapshot(session.groupId).channels.filter((channel) => visibleChannelIds.has(channel.id));
  }

  getMembers(groupId: string) {
    const snapshot = this.getSnapshot(groupId);

    if (snapshot.activeGroupId !== groupId) {
      return [];
    }

    return snapshot.agents;
  }

  getWorkspaceSession(workspaceSessionId: string) {
    return this.db.select().from(workspaceSessions).where(eq(workspaceSessions.id, workspaceSessionId)).get();
  }

  getWorkspaceProvider(workspaceSessionId: string): string | undefined {
    const session = this.getWorkspaceSession(workspaceSessionId);
    const adapter = session?.adapterConfigId
      ? this.db.select().from(adapterConfigs).where(eq(adapterConfigs.id, session.adapterConfigId)).get()
      : undefined;

    return adapter?.provider;
  }

  getReadyWorkspaceSessionIdsWithQueuedReceipts(groupId: string): string[] {
    const readySessions = this.db
      .select()
      .from(workspaceSessions)
      .where(and(eq(workspaceSessions.groupId, groupId), eq(workspaceSessions.status, "online")))
      .all()
      .filter((session) => !session.archivedAt);

    return readySessions
      .filter((session) =>
        this.db
          .select()
          .from(deliveryReceipts)
          .where(and(eq(deliveryReceipts.workspaceSessionId, session.id), eq(deliveryReceipts.status, "queued")))
          .get()
      )
      .map((session) => session.id);
  }

  updateWorkspaceSessionRuntime(
    workspaceSessionId: string,
    input: {
      status: WorkspaceStatus;
      processId?: number | null;
      lastError?: string | null;
      started?: boolean;
      seen?: boolean;
    }
  ) {
    const now = Date.now();
    const nextLastError = input.lastError ?? (input.status === "error" ? "Unknown provider runtime error" : null);

    this.db
      .update(workspaceSessions)
      .set({
        status: input.status,
        processId: input.processId,
        lastError: nextLastError,
        lastStartedAt: input.started ? now : undefined,
        lastSeenAt: input.seen ? now : undefined,
        updatedAt: now
      })
      .where(eq(workspaceSessions.id, workspaceSessionId))
      .run();

    return this.getWorkspaceSession(workspaceSessionId);
  }

  markWorkspaceReady(workspaceSessionId: string): AgentChatSnapshot {
    const session = this.getWorkspaceSession(workspaceSessionId);

    if (!session) {
      throw new Error(`Workspace session not found: ${workspaceSessionId}`);
    }

    if (session.archivedAt) {
      throw new Error(`Workspace session archived: ${workspaceSessionId}`);
    }

    this.updateWorkspaceSessionRuntime(workspaceSessionId, {
      status: "online",
      lastError: null,
      seen: true
    });

    return this.getSnapshot(session.groupId);
  }

  recordWorkspaceActivity(workspaceSessionId: string): AgentChatSnapshot {
    const session = this.getWorkspaceSession(workspaceSessionId);

    if (!session) {
      throw new Error(`Workspace session not found: ${workspaceSessionId}`);
    }

    if (session.archivedAt) {
      throw new Error(`Workspace session archived: ${workspaceSessionId}`);
    }

    this.updateWorkspaceSessionRuntime(workspaceSessionId, {
      status: "working",
      lastError: null,
      seen: true
    });

    return this.getSnapshot(session.groupId);
  }

  markStaleWorkspaceSessionsAttention(timeoutMs = defaultAttentionTimeoutMs, now = Date.now()): string[] {
    const candidates = this.db
      .select()
      .from(workspaceSessions)
      .where(inArray(workspaceSessions.status, ["starting", "working"]))
      .all()
      .filter((session) => !session.archivedAt);
    const changedGroupIds = new Set<string>();

    for (const session of candidates) {
      const lastActivityAt = session.lastSeenAt ?? session.lastStartedAt ?? session.updatedAt ?? session.createdAt;

      if (now - lastActivityAt < timeoutMs) {
        continue;
      }

      this.db
        .update(workspaceSessions)
        .set({
          status: "attention",
          lastError: `Attention required: no workspace activity for ${formatDuration(timeoutMs)} while waiting for agc ready. Open the workspace to inspect the real terminal.`,
          updatedAt: now
        })
        .where(eq(workspaceSessions.id, session.id))
        .run();
      changedGroupIds.add(session.groupId);
    }

    return [...changedGroupIds];
  }

  getWorkspaceSessionForAgent(groupId: string, agentId: string) {
    return this.db
      .select()
      .from(workspaceSessions)
      .where(and(eq(workspaceSessions.groupId, groupId), eq(workspaceSessions.agentId, agentId)))
      .get();
  }

  getWorkspaceSessionForParticipant(groupId: string, participantId: string) {
    return this.db
      .select()
      .from(workspaceSessions)
      .where(and(eq(workspaceSessions.groupId, groupId), eq(workspaceSessions.participantId, participantId)))
      .get();
  }

  private requireWorkspaceSessionForAgent(groupId: string, agentId: string) {
    const session = this.getWorkspaceSessionForAgent(groupId, agentId);

    if (!session || session.archivedAt) {
      throw new Error(`Workspace session not found for ${groupId}/${agentId}`);
    }

    return session;
  }

  private getParticipant(participantId: string) {
    const participant = this.db.select().from(agentParticipants).where(eq(agentParticipants.id, participantId)).get();

    if (!participant) {
      throw new Error(`Agent participant not found: ${participantId}`);
    }

    return participant;
  }

  private requireWorkspaceSessionForParticipant(groupId: string, participantId: string) {
    const session = this.getWorkspaceSessionForParticipant(groupId, participantId);

    if (!session || session.archivedAt) {
      throw new Error(`Workspace session not found for ${groupId}/${participantId}`);
    }

    return session;
  }

  getWorkspaceLaunchInfo(participantId: string, groupId?: string) {
    const snapshot = this.getSnapshot(groupId);
    const directParticipant = this.db.select().from(agentParticipants).where(eq(agentParticipants.id, participantId)).get();
    const matchingParticipant = this.db
      .select()
      .from(agentParticipants)
      .where(and(eq(agentParticipants.groupId, snapshot.activeGroupId), eq(agentParticipants.agentId, participantId)))
      .get();
    const participant =
      directParticipant && !directParticipant.archivedAt
        ? directParticipant
        : matchingParticipant && !matchingParticipant.archivedAt
          ? matchingParticipant
          : undefined;
    const agent = snapshot.agents.find((candidate) => candidate.id === participant?.id) ?? snapshot.agents.find((candidate) => candidate.agentId === participantId);
    const agentRow = participant?.agentId
      ? this.db.select().from(agents).where(eq(agents.id, participant.agentId)).get()
      : this.db.select().from(agents).where(eq(agents.id, participantId)).get();
    const adapter = agentRow?.adapterConfigId
      ? this.db.select().from(adapterConfigs).where(eq(adapterConfigs.id, agentRow.adapterConfigId)).get()
      : undefined;
    const group = this.getGroup(snapshot.activeGroupId);
    const session = participant
      ? this.getWorkspaceSessionForParticipant(snapshot.activeGroupId, participant.id)
      : this.getWorkspaceSessionForAgent(snapshot.activeGroupId, participantId);

    if (!agent || !group || !session || session.archivedAt || !adapter) {
      return undefined;
    }

    const probe = adapter.lastProbeJson ? JSON.parse(adapter.lastProbeJson) as Record<string, unknown> : undefined;

    if (!isStoredProbeVerified(adapter.provider, adapter.command, parseJsonArray(adapter.argsJson), probe)) {
      return undefined;
    }

    return {
      agentId: agent.agentId,
      agentName: agent.name,
      participantId: agent.participantId,
      groupId: snapshot.activeGroupId,
      projectPath: group.projectPath ?? process.cwd(),
      agentProvider: adapter?.provider,
      agentMode: adapter?.mode ?? "tmux",
      agentCommand: adapter?.command,
      agentArgs: parseJsonArray(adapter?.argsJson),
      agentEnv: parseJsonObject(adapter?.envJson),
      externalSessionId: this.ensureProviderExternalSessionId(session.id, adapter.provider, session.externalSessionId),
      workspaceSessionId: session.id,
      terminalId: session.terminalId,
      cwd: group.projectPath ?? undefined
    };
  }

  private ensureProviderExternalSessionId(workspaceSessionId: string, provider: string, existing: string | null): string | null {
    if (provider !== "claude") {
      return existing;
    }

    if (existing) {
      return existing;
    }

    const externalSessionId = randomUUID();

    this.db
      .update(workspaceSessions)
      .set({
        externalSessionId,
        externalSessionMetaJson: JSON.stringify({
          provider,
          createdBy: "agentchat",
          purpose: "stable-provider-session-id"
        }),
        updatedAt: Date.now()
      })
      .where(eq(workspaceSessions.id, workspaceSessionId))
      .run();

    return externalSessionId;
  }

  getSnapshot(activeGroupId?: string): AgentChatSnapshot {
    const allGroupRows = this.db.select().from(groups).orderBy(asc(groups.createdAt)).all();
    const groupRows = allGroupRows.filter((group) => !group.archivedAt);
    const activeGroup = groupRows.find((group) => group.id === activeGroupId) ?? groupRows[0];

    if (!activeGroup) {
      throw new Error("AgentChat database has no active groups. Seed data was not created or all groups were archived.");
    }

    const channelRows = this.db
      .select()
      .from(channels)
      .where(eq(channels.groupId, activeGroup.id))
      .orderBy(asc(channels.createdAt))
      .all()
      .filter((channel) => !channel.archivedAt);
    const visibleChannelIds = new Set(channelRows.map((channel) => channel.id));
    const channelMemberRows =
      channelRows.length > 0
        ? this.db
            .select()
            .from(channelMembers)
            .where(inArray(channelMembers.channelId, channelRows.map((channel) => channel.id)))
            .all()
            .filter((member) => !member.archivedAt)
        : [];
    const agentRows = this.db.select().from(agents).orderBy(asc(agents.createdAt)).all();
    const allParticipantRows = this.db
      .select()
      .from(agentParticipants)
      .where(eq(agentParticipants.groupId, activeGroup.id))
      .orderBy(asc(agentParticipants.createdAt))
      .all();
    const participantRows = allParticipantRows.filter((participant) => !participant.archivedAt);
    const activeParticipantIds = new Set(participantRows.map((participant) => participant.id));
    const sessionRows = this.db
      .select()
      .from(workspaceSessions)
      .where(eq(workspaceSessions.groupId, activeGroup.id))
      .all();
    const receiptRows = this.db
      .select()
      .from(deliveryReceipts)
      .where(eq(deliveryReceipts.groupId, activeGroup.id))
      .all()
      .filter((receipt) => visibleChannelIds.has(receipt.channelId));
    const messageRows =
      channelRows.length > 0
        ? this.db
            .select()
            .from(messages)
            .where(and(eq(messages.groupId, activeGroup.id), inArray(messages.channelId, channelRows.map((channel) => channel.id))))
            .orderBy(asc(messages.createdAt))
            .all()
        : [];

    const agentById = new Map(agentRows.map((agent) => [agent.id, agent]));
    const participantById = new Map(allParticipantRows.map((participant) => [participant.id, participant]));
    const sessionByParticipant = new Map(
      sessionRows
        .filter((session) => session.participantId)
        .map((session) => [session.participantId as string, session])
    );
    const sessionByAgent = new Map(sessionRows.map((session) => [session.agentId, session]));
    const receiptsByMessage = new Map<string, typeof receiptRows>();

    for (const receipt of receiptRows) {
      const bucket = receiptsByMessage.get(receipt.messageId) ?? [];
      bucket.push(receipt);
      receiptsByMessage.set(receipt.messageId, bucket);
    }

    const messagesView: MessageView[] = messageRows.map((message) => {
      const authorParticipant =
        message.senderParticipantId || message.senderType === "participant" ? participantById.get(message.senderParticipantId ?? message.senderId) : undefined;
      const authorAgent = message.senderType === "agent" ? agentById.get(message.senderId) : undefined;

      return {
        id: message.id,
        groupId: message.groupId,
        channelId: message.channelId,
        author: message.senderDisplayName ?? authorParticipant?.alias ?? authorAgent?.displayName ?? "Leileqi",
        authorInitials: message.senderInitials ?? authorParticipant?.initials ?? authorAgent?.initials ?? "LQ",
        authorColor: message.senderColor ?? authorParticipant?.color ?? authorAgent?.color ?? "#111827",
        source: message.sourceWorkspaceSessionId ? `via ${message.sourceWorkspaceSessionId.replace("ws-", "workspace #")}` : undefined,
        time: formatTime(message.createdAt) ?? "",
        body: message.body,
        receipts: (receiptsByMessage.get(message.id) ?? []).map((receipt) => {
          const participant = receipt.participantId ? participantById.get(receipt.participantId) : undefined;
          const agent = agentById.get(receipt.agentId);
          const session = receipt.participantId ? sessionByParticipant.get(receipt.participantId) : sessionByAgent.get(receipt.agentId);

          return {
            id: receipt.id,
            agentId: receipt.agentId,
            participantId: receipt.participantId ?? receipt.agentId,
            agentName: participant?.alias ?? agent?.displayName ?? receipt.agentId,
            workspace: session?.terminalId ?? receipt.workspaceSessionId,
            state: mapReceiptState(receipt.status),
            detail:
              receipt.status === "failed"
                ? receipt.lastError ?? receipt.reason ?? "queued for delivery"
                : receipt.status === "queued"
                  ? formatQueuedReceiptDetail(receipt, session)
                  : receipt.reason ?? "queued for delivery",
            deliveredAt: formatTime(receipt.deliveredAt)
          };
        })
      };
    });

    return {
      activeGroupId: activeGroup.id,
      projects: groupRows.map((group) => ({
        id: group.id,
        name: group.name,
        label: group.name
          .split(/\s+/)
          .map((part) => part.at(0))
          .join("")
          .slice(0, 2)
          .toUpperCase(),
        active: group.id === activeGroup.id
      })),
      channels: channelRows.map((channel) => ({
        id: channel.id,
        groupId: channel.groupId,
        name: channel.name,
        type: channel.type === "main" ? "main" : "subgroup",
        unread: receiptRows.filter((receipt) => receipt.channelId === channel.id && receipt.status === "queued").length,
        memberParticipantIds: channelMemberRows
          .filter(
            (member) =>
              member.channelId === channel.id &&
              member.memberType === "participant" &&
              activeParticipantIds.has(member.memberId)
          )
          .map((member) => member.memberId)
      })),
      agents: participantRows.map((participant) => {
        const agent = agentById.get(participant.agentId);
        const session = sessionByParticipant.get(participant.id) ?? sessionByAgent.get(participant.agentId);

        return {
          id: participant.id,
          agentId: participant.agentId,
          participantId: participant.id,
          name: participant.alias,
          globalName: agent?.displayName ?? participant.agentId,
          initials: participant.initials,
          color: participant.color,
          status: mapSessionStatus(session?.status),
          unread: receiptRows.filter((receipt) => (receipt.participantId ?? receipt.agentId) === participant.id && receipt.status === "queued").length,
          failed: receiptRows.filter((receipt) => (receipt.participantId ?? receipt.agentId) === participant.id && receipt.status === "failed").length,
          skipped: receiptRows.filter((receipt) => (receipt.participantId ?? receipt.agentId) === participant.id && receipt.status === "skipped").length,
          workspace: session?.terminalId ?? `workspace-${participant.id}`,
          workspaceSessionId: session?.id ?? `workspace-session-${participant.id}`,
          runtimeDetail: session?.lastError ?? undefined
        };
      }),
      messages: messagesView
    };
  }

  getAgentDirectory() {
    const agentRows = this.db.select().from(agents).orderBy(asc(agents.createdAt)).all();
    const adapterRows = this.db.select().from(adapterConfigs).all();
    const groupRows = this.db.select().from(groups).all();
    const participantRows = this.db.select().from(agentParticipants).all();
    const adapterByAgent = new Map(adapterRows.map((adapter) => [adapter.agentId, adapter]));
    const groupById = new Map(groupRows.map((group) => [group.id, group]));

    return agentRows.map((agent) => {
      const adapter = adapterByAgent.get(agent.id);
      const probe = adapter?.lastProbeJson ? JSON.parse(adapter.lastProbeJson) as Record<string, unknown> : undefined;

      return {
        id: agent.id,
        displayName: agent.displayName,
        kind: agent.kind,
        initials: agent.initials,
        color: agent.color,
        verified: adapter ? isStoredProbeVerified(adapter.provider, adapter.command, parseJsonArray(adapter.argsJson), probe) : false,
        provider: adapter?.provider ?? agent.kind,
        providerVersion: adapter?.providerVersion ?? undefined,
        mode: adapter?.mode === "native_terminal" || adapter?.mode === "bridge" ? adapter.mode : "tmux",
        command: adapter?.command ?? "",
        args: parseJsonArray(adapter?.argsJson),
        defaultCwd: adapter?.defaultCwd ?? undefined,
        env: parseJsonObject(adapter?.envJson),
        lastProbeJson: adapter?.lastProbeJson ?? undefined,
        usedByProjects: participantRows
          .filter((participant) => participant.agentId === agent.id)
          .map((participant) => ({
            groupId: participant.groupId,
            groupName: groupById.get(participant.groupId)?.name ?? participant.groupId,
            alias: participant.alias,
            archived: Boolean(participant.archivedAt)
          }))
      };
    });
  }

  createAgentDirectoryItem(input: CreateAgentDirectoryInput) {
    const now = Date.now();
    const agentId = `agent-${randomUUID()}`;
    const adapterId = `adapter-${agentId}`;
    const displayName = input.displayName.trim();

    if (!displayName) {
      throw new Error("displayName is required");
    }

    const lastProbeJson = input.adapter.lastProbeJson ? JSON.parse(input.adapter.lastProbeJson) as Record<string, unknown> : undefined;

    if (input.adapter.provider !== "custom" && input.adapter.mode === "bridge") {
      throw new Error("Preset providers must use tmux or native_terminal real workspace mode");
    }

    if (input.adapter.provider !== "custom" && isLegacyRealAgentBridgeCommand(input.adapter.command, input.adapter.args)) {
      throw new Error("Preset providers cannot use agc real-agent; use the real provider CLI adapter instead");
    }

    validateSavedProbe(input, lastProbeJson);

    this.db
      .insert(adapterConfigs)
      .values({
        id: adapterId,
        agentId,
        name: displayName,
        mode: input.adapter.mode,
        provider: input.adapter.provider,
        command: input.adapter.command,
        argsJson: JSON.stringify(input.adapter.args),
        defaultCwd: input.adapter.defaultCwd,
        envJson: input.adapter.env ? JSON.stringify(input.adapter.env) : null,
        supportsMcp: input.adapter.supportsMcp ?? true,
        providerVersion: input.adapter.providerVersion,
        lastProbeJson: input.adapter.lastProbeJson,
        lastProbedAt: now,
        createdAt: now,
        updatedAt: now
      })
      .run();

    this.db
      .insert(agents)
      .values({
        id: agentId,
        displayName,
        kind: input.kind,
        adapterConfigId: adapterId,
        color: input.color ?? pickColor(displayName),
        initials: input.initials ?? makeInitials(displayName),
        createdAt: now,
        updatedAt: now
      })
      .run();

    return this.getAgentDirectory();
  }

  addAgentParticipant(input: AddAgentParticipantInput): AgentChatSnapshot {
    const now = Date.now();
    const alias = input.alias.trim();
    const group = this.getGroup(input.groupId);
    const agent = this.db.select().from(agents).where(eq(agents.id, input.agentId)).get();
    const adapter = agent?.adapterConfigId
      ? this.db.select().from(adapterConfigs).where(eq(adapterConfigs.id, agent.adapterConfigId)).get()
      : undefined;

    if (!group || group.archivedAt || !agent || !adapter) {
      throw new Error("Group, agent, and adapter are required");
    }

    const probe = adapter.lastProbeJson ? JSON.parse(adapter.lastProbeJson) as Record<string, unknown> : undefined;

    if (!isStoredProbeVerified(adapter.provider, adapter.command, parseJsonArray(adapter.argsJson), probe)) {
      throw new Error("Only verified agents can be added to a project");
    }

    if (!alias) {
      throw new Error("alias is required");
    }

    const participants = this.db.select().from(agentParticipants).where(eq(agentParticipants.groupId, input.groupId)).all();
    const duplicateAlias = participants.find((participant) => participant.alias === alias && !participant.archivedAt);

    if (duplicateAlias) {
      throw new Error(`Alias already exists in this project: ${alias}`);
    }

    const archived = participants.find(
      (participant) => participant.agentId === input.agentId && participant.alias === alias && Boolean(participant.archivedAt)
    );
    const participantId = archived?.id ?? `participant-${randomUUID()}`;
    const mainChannel = this.db
      .select()
      .from(channels)
      .where(and(eq(channels.groupId, input.groupId), eq(channels.type, "main")))
      .get();

    if (!mainChannel || mainChannel.archivedAt) {
      throw new Error(`Main channel not found for group: ${input.groupId}`);
    }

    if (archived) {
      this.db
        .update(agentParticipants)
        .set({ archivedAt: null, updatedAt: now })
        .where(eq(agentParticipants.id, archived.id))
        .run();
    } else {
      this.db
        .insert(agentParticipants)
        .values({
          id: participantId,
          groupId: input.groupId,
          agentId: input.agentId,
          alias,
          initials: makeInitials(alias),
          color: agent.color,
          createdByUserId: userId,
          createdAt: now,
          updatedAt: now
        })
        .run();
    }

    this.ensureParticipantMembership(input.groupId, mainChannel.id, participantId, now);

    const existingSession = this.getWorkspaceSessionForParticipant(input.groupId, participantId);

    if (existingSession) {
      this.db
        .update(workspaceSessions)
        .set({ archivedAt: null, updatedAt: now, status: "offline", processId: null, lastError: null })
        .where(eq(workspaceSessions.id, existingSession.id))
        .run();
    } else {
      this.db
        .insert(workspaceSessions)
        .values({
          id: `ws-${participantId}`,
          groupId: input.groupId,
          agentId: input.agentId,
          participantId,
          adapterConfigId: adapter.id,
          cwd: group.projectPath ?? process.cwd(),
          status: "offline",
          terminalId: `terminal-${participantId}`,
          createdAt: now,
          updatedAt: now
        })
        .run();
    }

    return this.getSnapshot(input.groupId);
  }

  createUserMessage(input: CreateMessageInput): AgentChatSnapshot {
    const now = Date.now();
    const messageId = `msg-${randomUUID()}`;
    const group = this.getGroup(input.groupId);
    const channel = this.db.select().from(channels).where(eq(channels.id, input.channelId)).get();

    if (!group || group.archivedAt) {
      throw new Error("Group not found or archived");
    }

    if (!channel || channel.groupId !== input.groupId || channel.archivedAt) {
      throw new Error("Target channel does not exist in this group");
    }

    const activeParticipantRows = this.db
      .select()
      .from(agentParticipants)
      .where(eq(agentParticipants.groupId, input.groupId))
      .all()
      .filter((participant) => !participant.archivedAt);
    const activeParticipantIds = new Set(activeParticipantRows.map((participant) => participant.id));
    const channelAgentMembers = this.db
      .select()
      .from(channelMembers)
      .where(and(eq(channelMembers.channelId, input.channelId), eq(channelMembers.memberType, "participant")))
      .all()
      .filter((member) => !member.archivedAt && activeParticipantIds.has(member.memberId));

    this.db
      .insert(messages)
      .values({
        id: messageId,
        groupId: input.groupId,
        channelId: input.channelId,
        senderType: "user",
        senderId: userId,
        senderDisplayName: "Leileqi",
        senderInitials: "LQ",
        senderColor: "#111827",
        body: input.body,
        bodyFormat: "plain",
        createdAt: now
      })
      .run();

    if (channelAgentMembers.length > 0) {
      this.db
        .insert(deliveryReceipts)
        .values(
          channelAgentMembers.map((member) => ({
            id: `receipt-${messageId}-${member.memberId}`,
            messageId,
            groupId: input.groupId,
            channelId: input.channelId,
            agentId: this.getParticipant(member.memberId).agentId,
            participantId: member.memberId,
            workspaceSessionId: this.requireWorkspaceSessionForParticipant(input.groupId, member.memberId).id,
            status: "queued",
            reason: "queued outside agent workspace",
            attemptCount: 0,
            createdAt: now,
            updatedAt: now
          }))
        )
        .run();
    }

    return this.getSnapshot(input.groupId);
  }

  createGroup(input: CreateGroupInput): AgentChatSnapshot {
    const now = Date.now();
    const groupId = `group-${randomUUID()}`;
    const mainChannelId = `main-${groupId}`;
    const projectPath = input.projectPath?.trim() || defaultProjectPath(input.name, groupId);

    mkdirSync(projectPath, { recursive: true });

    this.db
      .insert(groups)
      .values({
        id: groupId,
        name: input.name,
        description: input.description ?? "AgentChat project group.",
        projectPath,
        createdByUserId: userId,
        createdAt: now,
        updatedAt: now
      })
      .run();
    this.db
      .insert(groupMembers)
      .values([{ groupId, memberType: "user", memberId: userId, role: "owner", joinedAt: now }])
      .run();
    this.db
      .insert(channels)
      .values({
        id: mainChannelId,
        groupId,
        type: "main",
        name: "main",
        createdByType: "user",
        createdById: userId,
        createdAt: now
      })
      .run();
    this.db
      .insert(channelMembers)
      .values([{ channelId: mainChannelId, memberType: "user", memberId: userId, joinedAt: now }])
      .run();

    return this.getSnapshot(groupId);
  }

  archiveGroup(groupId: string): AgentChatSnapshot {
    const now = Date.now();
    const group = this.getGroup(groupId);
    const activeGroups = this.db.select().from(groups).all().filter((candidate) => !candidate.archivedAt);

    if (!group || group.archivedAt) {
      throw new Error("Group not found or already archived");
    }

    if (activeGroups.length <= 1) {
      throw new Error("Cannot delete the last project group");
    }

    const groupChannelIds = this.db
      .select()
      .from(channels)
      .where(eq(channels.groupId, groupId))
      .all()
      .map((channel) => channel.id);

    this.db
      .update(groups)
      .set({
        archivedAt: now,
        updatedAt: now
      })
      .where(eq(groups.id, groupId))
      .run();
    this.db.update(groupMembers).set({ archivedAt: now }).where(eq(groupMembers.groupId, groupId)).run();
    this.db
      .update(channels)
      .set({
        archivedAt: now
      })
      .where(eq(channels.groupId, groupId))
      .run();

    if (groupChannelIds.length > 0) {
      this.db.update(channelMembers).set({ archivedAt: now }).where(inArray(channelMembers.channelId, groupChannelIds)).run();
    }

    this.db
      .update(agentParticipants)
      .set({
        archivedAt: now,
        updatedAt: now
      })
      .where(eq(agentParticipants.groupId, groupId))
      .run();
    this.db
      .update(workspaceSessions)
      .set({
        archivedAt: now,
        status: "offline",
        processId: null,
        lastError: "project group archived",
        updatedAt: now
      })
      .where(eq(workspaceSessions.groupId, groupId))
      .run();
    this.db
      .update(deliveryReceipts)
      .set({
        status: "skipped",
        reason: "project group archived; delivery skipped",
        skippedAt: now,
        updatedAt: now
      })
      .where(and(eq(deliveryReceipts.groupId, groupId), inArray(deliveryReceipts.status, ["queued", "delivering"])))
      .run();

    const nextGroup = activeGroups.find((candidate) => candidate.id !== groupId);

    return this.getSnapshot(nextGroup?.id);
  }

  archiveChannel(groupId: string, channelId: string): AgentChatSnapshot {
    const now = Date.now();
    const group = this.getGroup(groupId);
    const channel = this.db.select().from(channels).where(eq(channels.id, channelId)).get();

    if (!group || group.archivedAt) {
      throw new Error("Group not found or archived");
    }

    if (!channel || channel.groupId !== groupId || channel.archivedAt) {
      throw new Error("Channel not found or already archived");
    }

    if (channel.type === "main") {
      throw new Error("Main channel cannot be deleted; delete the project group instead");
    }

    this.db
      .update(channels)
      .set({
        archivedAt: now
      })
      .where(eq(channels.id, channelId))
      .run();
    this.db.update(channelMembers).set({ archivedAt: now }).where(eq(channelMembers.channelId, channelId)).run();
    this.db
      .update(deliveryReceipts)
      .set({
        status: "skipped",
        reason: "channel archived; delivery skipped",
        skippedAt: now,
        updatedAt: now
      })
      .where(
        and(
          eq(deliveryReceipts.groupId, groupId),
          eq(deliveryReceipts.channelId, channelId),
          inArray(deliveryReceipts.status, ["queued", "delivering"])
        )
      )
      .run();

    return this.getSnapshot(groupId);
  }

  removeParticipantFromGroup(groupId: string, participantId: string): AgentChatSnapshot {
    const now = Date.now();
    const group = this.getGroup(groupId);
    const participant = this.db
      .select()
      .from(agentParticipants)
      .where(and(eq(agentParticipants.groupId, groupId), eq(agentParticipants.id, participantId)))
      .get();

    if (!group || group.archivedAt) {
      throw new Error("Group not found or archived");
    }

    if (!participant || participant.archivedAt) {
      throw new Error("Participant not found or already archived");
    }

    const groupChannelIds = this.db
      .select()
      .from(channels)
      .where(eq(channels.groupId, groupId))
      .all()
      .map((channel) => channel.id);

    this.db
      .update(agentParticipants)
      .set({
        archivedAt: now,
        updatedAt: now
      })
      .where(eq(agentParticipants.id, participantId))
      .run();
    this.db
      .update(groupMembers)
      .set({ archivedAt: now })
      .where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.memberType, "participant"), eq(groupMembers.memberId, participantId)))
      .run();

    if (groupChannelIds.length > 0) {
      this.db
        .update(channelMembers)
        .set({ archivedAt: now })
        .where(
          and(
            inArray(channelMembers.channelId, groupChannelIds),
            eq(channelMembers.memberType, "participant"),
            eq(channelMembers.memberId, participantId)
          )
        )
        .run();
    }

    this.db
      .update(workspaceSessions)
      .set({
        archivedAt: now,
        status: "offline",
        processId: null,
        lastError: "participant removed from project",
        updatedAt: now
      })
      .where(and(eq(workspaceSessions.groupId, groupId), eq(workspaceSessions.participantId, participantId)))
      .run();
    this.db
      .update(deliveryReceipts)
      .set({
        status: "skipped",
        reason: "participant removed; delivery skipped",
        skippedAt: now,
        updatedAt: now
      })
      .where(
        and(
          eq(deliveryReceipts.groupId, groupId),
          eq(deliveryReceipts.participantId, participantId),
          inArray(deliveryReceipts.status, ["queued", "delivering"])
        )
      )
      .run();

    return this.getSnapshot(groupId);
  }

  addChannelMember(groupId: string, channelId: string, participantId: string): AgentChatSnapshot {
    const now = Date.now();
    const group = this.getGroup(groupId);
    const channel = this.db.select().from(channels).where(eq(channels.id, channelId)).get();
    const participant = this.db
      .select()
      .from(agentParticipants)
      .where(and(eq(agentParticipants.groupId, groupId), eq(agentParticipants.id, participantId)))
      .get();
    const groupMembership = this.db
      .select()
      .from(groupMembers)
      .where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.memberType, "participant"), eq(groupMembers.memberId, participantId)))
      .get();

    if (!group || group.archivedAt) {
      throw new Error("Group not found or archived");
    }

    if (!channel || channel.groupId !== groupId || channel.archivedAt) {
      throw new Error("Channel not found or archived");
    }

    if (channel.type === "main") {
      throw new Error("Main channel membership follows project membership");
    }

    if (!participant || participant.archivedAt || !groupMembership || groupMembership.archivedAt) {
      throw new Error("Participant must be an active project member before joining a channel");
    }

    const channelMembership = this.db
      .select()
      .from(channelMembers)
      .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.memberType, "participant"), eq(channelMembers.memberId, participantId)))
      .get();

    if (channelMembership) {
      this.db
        .update(channelMembers)
        .set({ archivedAt: null })
        .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.memberType, "participant"), eq(channelMembers.memberId, participantId)))
        .run();
    } else {
      this.db
        .insert(channelMembers)
        .values({
          channelId,
          memberType: "participant",
          memberId: participantId,
          joinedAt: now
        })
        .run();
    }

    return this.getSnapshot(groupId);
  }

  removeChannelMember(groupId: string, channelId: string, participantId: string): AgentChatSnapshot {
    const now = Date.now();
    const group = this.getGroup(groupId);
    const channel = this.db.select().from(channels).where(eq(channels.id, channelId)).get();
    const channelMembership = this.db
      .select()
      .from(channelMembers)
      .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.memberType, "participant"), eq(channelMembers.memberId, participantId)))
      .get();

    if (!group || group.archivedAt) {
      throw new Error("Group not found or archived");
    }

    if (!channel || channel.groupId !== groupId || channel.archivedAt) {
      throw new Error("Channel not found or archived");
    }

    if (channel.type === "main") {
      throw new Error("Main channel membership follows project membership");
    }

    if (!channelMembership || channelMembership.archivedAt) {
      throw new Error("Participant is not an active member of this channel");
    }

    this.db
      .update(channelMembers)
      .set({ archivedAt: now })
      .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.memberType, "participant"), eq(channelMembers.memberId, participantId)))
      .run();
    this.db
      .update(deliveryReceipts)
      .set({
        status: "skipped",
        reason: "channel member removed; delivery skipped",
        skippedAt: now,
        updatedAt: now
      })
      .where(
        and(
          eq(deliveryReceipts.groupId, groupId),
          eq(deliveryReceipts.channelId, channelId),
          eq(deliveryReceipts.participantId, participantId),
          inArray(deliveryReceipts.status, ["queued", "delivering"])
        )
      )
      .run();

    return this.getSnapshot(groupId);
  }

  createAgentMessage(input: CreateAgentMessageInput): AgentChatSnapshot {
    const session = this.getWorkspaceSession(input.workspaceSessionId);
    const participant = this.getParticipant(input.participantId);

    if (
      !session ||
      session.archivedAt ||
      participant.archivedAt ||
      session.agentId !== input.agentId ||
      session.participantId !== input.participantId ||
      session.groupId !== input.groupId ||
      participant.agentId !== input.agentId
    ) {
      throw new Error("Workspace identity does not match the requested agent message");
    }

    const now = Date.now();
    const messageId = `msg-${randomUUID()}`;
    const channel = this.db.select().from(channels).where(eq(channels.id, input.channelId)).get();

    if (!channel || channel.groupId !== input.groupId || channel.archivedAt) {
      throw new Error("Target channel does not exist in this group");
    }

    const senderChannelMember = this.db
      .select()
      .from(channelMembers)
      .where(
        and(
          eq(channelMembers.channelId, input.channelId),
          eq(channelMembers.memberType, "participant"),
          eq(channelMembers.memberId, input.participantId)
        )
      )
      .get();

    if (!senderChannelMember || senderChannelMember.archivedAt) {
      throw new Error("Agent participant is not a member of the target channel");
    }

    const channelAgentMembers = this.db
      .select()
      .from(channelMembers)
      .where(and(eq(channelMembers.channelId, input.channelId), eq(channelMembers.memberType, "participant")))
      .all();

    this.db
      .insert(messages)
      .values({
        id: messageId,
        groupId: input.groupId,
        channelId: input.channelId,
        senderType: "participant",
        senderId: input.participantId,
        senderParticipantId: input.participantId,
        senderDisplayName: participant.alias,
        senderInitials: participant.initials,
        senderColor: participant.color,
        sourceWorkspaceSessionId: input.workspaceSessionId,
        body: input.body,
        bodyFormat: "plain",
        createdAt: now
      })
      .run();

    const targetMembers = channelAgentMembers.filter((member) => member.memberId !== input.participantId && !member.archivedAt);

    if (targetMembers.length > 0) {
      this.db
        .insert(deliveryReceipts)
        .values(
          targetMembers.map((member) => ({
            id: `receipt-${messageId}-${member.memberId}`,
            messageId,
            groupId: input.groupId,
            channelId: input.channelId,
            agentId: this.getParticipant(member.memberId).agentId,
            participantId: member.memberId,
            workspaceSessionId: this.requireWorkspaceSessionForParticipant(input.groupId, member.memberId).id,
            status: "queued",
            reason: "queued outside agent workspace",
            attemptCount: 0,
            createdAt: now,
            updatedAt: now
          }))
        )
        .run();
    }

    return this.getSnapshot(input.groupId);
  }

  createSubgroup(input: CreateSubgroupInput): AgentChatSnapshot {
    const session = this.getWorkspaceSession(input.creatorWorkspaceSessionId);
    const creatorParticipantId =
      input.creatorParticipantId ??
      session?.participantId ??
      this.db
        .select()
        .from(agentParticipants)
        .where(and(eq(agentParticipants.groupId, input.groupId), eq(agentParticipants.agentId, input.creatorAgentId)))
        .get()?.id;

    if (!creatorParticipantId) {
      throw new Error("Subgroup creator participant not found");
    }

    const creatorParticipant = this.getParticipant(creatorParticipantId);

    if (
      !session ||
      session.agentId !== input.creatorAgentId ||
      session.participantId !== creatorParticipantId ||
      session.groupId !== input.groupId ||
      creatorParticipant.agentId !== input.creatorAgentId
    ) {
      throw new Error("Workspace identity does not match the subgroup creator");
    }

    const group = this.getGroup(input.groupId);

    if (session.archivedAt || creatorParticipant.archivedAt) {
      throw new Error("Subgroup creator workspace or participant is archived");
    }

    if (!group || group.archivedAt) {
      throw new Error(`Group not found: ${input.groupId}`);
    }

    const mainChannel = this.db
      .select()
      .from(channels)
      .where(and(eq(channels.groupId, input.groupId), eq(channels.type, "main")))
      .get();

    if (!mainChannel || mainChannel.archivedAt) {
      throw new Error(`Main channel not found for group: ${input.groupId}`);
    }

    const activeParticipantIds = new Set(
      this.db
        .select()
        .from(agentParticipants)
        .where(eq(agentParticipants.groupId, input.groupId))
        .all()
        .filter((participant) => !participant.archivedAt)
        .map((participant) => participant.id)
    );
    const parentAgentMembers = this.db
      .select()
      .from(channelMembers)
      .where(and(eq(channelMembers.channelId, mainChannel.id), eq(channelMembers.memberType, "participant")))
      .all()
      .filter((member) => !member.archivedAt && activeParticipantIds.has(member.memberId));
    const allowedParticipantIds = new Set(parentAgentMembers.map((member) => member.memberId));
    const explicitParticipantIds = input.memberParticipantIds ?? [];
    const resolveParticipantMemberId = (memberId: string) =>
      allowedParticipantIds.has(memberId)
        ? memberId
        : this.db
            .select()
            .from(agentParticipants)
            .where(and(eq(agentParticipants.groupId, input.groupId), eq(agentParticipants.agentId, memberId)))
            .get()?.id ?? memberId;
    const requestedMemberIds =
      explicitParticipantIds.length > 0
        ? explicitParticipantIds.map(resolveParticipantMemberId)
        : (input.memberAgentIds ?? []).map(resolveParticipantMemberId);
    const subgroupParticipantIds = [...new Set([creatorParticipantId, ...requestedMemberIds.filter(Boolean)])];
    const invalidParticipantIds = subgroupParticipantIds.filter((participantId) => !allowedParticipantIds.has(participantId));

    if (invalidParticipantIds.length > 0) {
      throw new Error(`Subgroup members must already be parent group members/participants: ${invalidParticipantIds.join(", ")}`);
    }

    const now = Date.now();
    const channelId = `subgroup-${randomUUID()}`;
    const initialMessageId = `msg-${randomUUID()}`;
    const systemMessageId = `msg-${randomUUID()}`;

    this.db
      .insert(channels)
      .values({
        id: channelId,
        groupId: input.groupId,
        type: "subgroup",
        name: input.name,
        createdByType: "participant",
        createdById: creatorParticipantId,
        parentChannelId: mainChannel.id,
        createdAt: now
      })
      .run();

    this.db
      .insert(channelMembers)
      .values([
        { channelId, memberType: "user", memberId: userId, joinedAt: now },
        ...subgroupParticipantIds.map((participantId) => ({
          channelId,
          memberType: "participant",
          memberId: participantId,
          joinedAt: now
        }))
      ])
      .run();

    this.db
      .insert(messages)
      .values({
        id: initialMessageId,
        groupId: input.groupId,
        channelId,
        senderType: "participant",
        senderId: creatorParticipantId,
        senderParticipantId: creatorParticipantId,
        senderDisplayName: creatorParticipant.alias,
        senderInitials: creatorParticipant.initials,
        senderColor: creatorParticipant.color,
        sourceWorkspaceSessionId: input.creatorWorkspaceSessionId,
        body: input.message,
        bodyFormat: "plain",
        createdAt: now
      })
      .run();

    const targetParticipantIds = subgroupParticipantIds.filter((participantId) => participantId !== creatorParticipantId);

    if (targetParticipantIds.length > 0) {
      this.db
        .insert(deliveryReceipts)
        .values(
          targetParticipantIds.map((participantId) => ({
            id: `receipt-${initialMessageId}-${participantId}`,
            messageId: initialMessageId,
            groupId: input.groupId,
            channelId,
            agentId: this.getParticipant(participantId).agentId,
            participantId,
            workspaceSessionId: this.requireWorkspaceSessionForParticipant(input.groupId, participantId).id,
            status: "queued",
            reason: "queued outside agent workspace",
            attemptCount: 0,
            createdAt: now,
            updatedAt: now
          }))
        )
        .run();
    }

    this.db
      .insert(messages)
      .values({
        id: systemMessageId,
        groupId: input.groupId,
        channelId: mainChannel.id,
        senderType: "system",
        senderId: "system",
        senderDisplayName: "System",
        senderInitials: "SY",
        senderColor: "#6b7280",
        body: `${this.formatSender("participant", creatorParticipantId)} created subgroup #${input.name}.`,
        bodyFormat: "plain",
        createdAt: now + 1
      })
      .run();

    return this.getSnapshot(input.groupId);
  }

  getInboxStatus(workspaceSessionId: string) {
    const receiptRows = this.db
      .select()
      .from(deliveryReceipts)
      .where(eq(deliveryReceipts.workspaceSessionId, workspaceSessionId))
      .all();
    const channelRows = this.db.select().from(channels).all();
    const channelById = new Map(channelRows.map((channel) => [channel.id, channel]));
    const buckets = new Map<string, { channelId: string; channelName: string; queued: number; failed: number; skipped: number }>();

    for (const receipt of receiptRows) {
      const bucket = buckets.get(receipt.channelId) ?? {
        channelId: receipt.channelId,
        channelName: channelById.get(receipt.channelId)?.name ?? receipt.channelId,
        queued: 0,
        failed: 0,
        skipped: 0
      };

      if (receipt.status === "queued") {
        bucket.queued += 1;
      } else if (receipt.status === "failed") {
        bucket.failed += 1;
      } else if (receipt.status === "skipped") {
        bucket.skipped += 1;
      }

      buckets.set(receipt.channelId, bucket);
    }

    return [...buckets.values()].filter((bucket) => bucket.queued > 0 || bucket.failed > 0 || bucket.skipped > 0);
  }

  getChannelNote(workspaceSessionId: string, channelId: string) {
    const note = this.db
      .select()
      .from(channelNotes)
      .where(and(eq(channelNotes.workspaceSessionId, workspaceSessionId), eq(channelNotes.channelId, channelId)))
      .get();

    return {
      workspaceSessionId,
      channelId,
      note: note?.note ?? ""
    };
  }

  setChannelNote(workspaceSessionId: string, agentId: string, channelId: string, note: string) {
    const now = Date.now();
    const session = this.getWorkspaceSession(workspaceSessionId);
    const existing = this.db
      .select()
      .from(channelNotes)
      .where(and(eq(channelNotes.workspaceSessionId, workspaceSessionId), eq(channelNotes.channelId, channelId)))
      .get();

    if (existing) {
      this.db
        .update(channelNotes)
        .set({
          note,
          updatedAt: now
        })
        .where(eq(channelNotes.id, existing.id))
        .run();
    } else {
      this.db
        .insert(channelNotes)
        .values({
          id: `note-${randomUUID()}`,
          workspaceSessionId,
          channelId,
          agentId,
          participantId: session?.participantId,
          note,
          createdAt: now,
          updatedAt: now
        })
        .run();
    }

    return this.getChannelNote(workspaceSessionId, channelId);
  }

  appendChannelNote(workspaceSessionId: string, agentId: string, channelId: string, note: string) {
    const existing = this.getChannelNote(workspaceSessionId, channelId).note;
    const nextNote = existing ? `${existing}\n${note}` : note;

    return this.setChannelNote(workspaceSessionId, agentId, channelId, nextNote);
  }

  clearChannelNote(workspaceSessionId: string, channelId: string) {
    this.db
      .delete(channelNotes)
      .where(and(eq(channelNotes.workspaceSessionId, workspaceSessionId), eq(channelNotes.channelId, channelId)))
      .run();

    return this.getChannelNote(workspaceSessionId, channelId);
  }

  private ensureParticipantMembership(groupId: string, mainChannelId: string, participantId: string, now: number): void {
    const groupMembership = this.db
      .select()
      .from(groupMembers)
      .where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.memberType, "participant"), eq(groupMembers.memberId, participantId)))
      .get();

    if (groupMembership) {
      this.db
        .update(groupMembers)
        .set({ archivedAt: null })
        .where(and(eq(groupMembers.groupId, groupId), eq(groupMembers.memberType, "participant"), eq(groupMembers.memberId, participantId)))
        .run();
    } else {
      this.db
        .insert(groupMembers)
        .values({ groupId, memberType: "participant", memberId: participantId, role: "member", joinedAt: now })
        .run();
    }

    const channelMembership = this.db
      .select()
      .from(channelMembers)
      .where(and(eq(channelMembers.channelId, mainChannelId), eq(channelMembers.memberType, "participant"), eq(channelMembers.memberId, participantId)))
      .get();

    if (channelMembership) {
      this.db
        .update(channelMembers)
        .set({ archivedAt: null })
        .where(and(eq(channelMembers.channelId, mainChannelId), eq(channelMembers.memberType, "participant"), eq(channelMembers.memberId, participantId)))
        .run();
    } else {
      this.db
        .insert(channelMembers)
        .values({ channelId: mainChannelId, memberType: "participant", memberId: participantId, joinedAt: now })
        .run();
    }
  }

  skipDeliveryReceipt(receiptId: string): AgentChatSnapshot {
    const now = Date.now();
    const receipt = this.db.select().from(deliveryReceipts).where(eq(deliveryReceipts.id, receiptId)).get();

    if (!receipt) {
      throw new Error(`Delivery receipt not found: ${receiptId}`);
    }

    this.db
      .update(deliveryReceipts)
      .set({
        status: "skipped",
        reason: "skipped by user; history has a gap",
        skippedAt: now,
        updatedAt: now
      })
      .where(eq(deliveryReceipts.id, receiptId))
      .run();

    return this.getSnapshot(receipt.groupId);
  }

  retryDeliveryReceipt(receiptId: string): AgentChatSnapshot {
    const now = Date.now();
    const receipt = this.db.select().from(deliveryReceipts).where(eq(deliveryReceipts.id, receiptId)).get();

    if (!receipt) {
      throw new Error(`Delivery receipt not found: ${receiptId}`);
    }

    this.db
      .update(deliveryReceipts)
      .set({
        status: "queued",
        reason: "queued for retry",
        failedAt: null,
        skippedAt: null,
        lastError: null,
        updatedAt: now
      })
      .where(eq(deliveryReceipts.id, receiptId))
      .run();

    return this.getSnapshot(receipt.groupId);
  }

  async deliverQueuedWorkspaceMessages(
    workspaceSessionId: string,
    writeToWorkspace: (workspaceSessionId: string, batchText: string) => void | Promise<void>
  ): Promise<AgentChatSnapshot> {
    const session = this.db.select().from(workspaceSessions).where(eq(workspaceSessions.id, workspaceSessionId)).get();

    if (!session) {
      throw new Error(`Workspace session not found: ${workspaceSessionId}`);
    }

    if (session.archivedAt) {
      throw new Error(`Workspace session archived: ${workspaceSessionId}`);
    }

    const queuedReceipts = this.db
      .select()
      .from(deliveryReceipts)
      .where(and(eq(deliveryReceipts.workspaceSessionId, workspaceSessionId), eq(deliveryReceipts.status, "queued")))
      .orderBy(asc(deliveryReceipts.createdAt))
      .limit(maxBatchMessages)
      .all();

    if (queuedReceipts.length === 0) {
      return this.markWorkspaceReady(workspaceSessionId);
    }

    const batchId = `batch-${randomUUID()}`;
    const now = Date.now();
    const batchText = this.buildUnreadBatch(batchId, session, queuedReceipts, now);
    const channelCount = new Set(queuedReceipts.map((receipt) => receipt.channelId)).size;
    const batchFilePath = this.writeBatchFile(session.groupId, batchId, batchText);
    const provider = this.getWorkspaceProvider(workspaceSessionId);
    const workspaceDeliveryText = this.formatWorkspaceDeliveryText(provider, batchText, batchFilePath);

    this.db
      .insert(deliveryBatches)
      .values({
        id: batchId,
        workspaceSessionId,
        groupId: session.groupId,
        agentId: session.agentId,
        participantId: session.participantId,
        status: "delivering",
        messageCount: queuedReceipts.length,
        channelCount,
        inlineBytes: Buffer.byteLength(batchText, "utf8"),
        batchFilePath,
        createdAt: now
      })
      .run();

    this.db
      .update(deliveryReceipts)
      .set({
        status: "delivering",
        reason: "writing unread batch to terminal stdin",
        attemptCount: sql`${deliveryReceipts.attemptCount} + 1`,
        batchId,
        updatedAt: now
      })
      .where(inArray(deliveryReceipts.id, queuedReceipts.map((receipt) => receipt.id)))
      .run();

    try {
      await writeToWorkspace(workspaceSessionId, `${workspaceDeliveryText}\n`);

      const deliveredAt = Date.now();
      this.db
        .update(deliveryReceipts)
        .set({
          status: "delivered",
          reason: workspaceDeliveryText === batchText ? "delivered through terminal stdin" : "delivered through terminal stdin with batch file path",
          deliveredAt,
          failedAt: null,
          lastError: null,
          updatedAt: deliveredAt
        })
        .where(inArray(deliveryReceipts.id, queuedReceipts.map((receipt) => receipt.id)))
        .run();
      this.db
        .update(deliveryBatches)
        .set({
          status: "delivered",
          deliveredAt
        })
        .where(eq(deliveryBatches.id, batchId))
        .run();
      this.updateWorkspaceSessionRuntime(workspaceSessionId, {
        status: "working",
        lastError: null,
        seen: true
      });
    } catch (error) {
      const failedAt = Date.now();
      const message = error instanceof Error ? error.message : "stdin write failed";

      this.db
        .update(deliveryReceipts)
        .set({
          status: "failed",
          reason: "stdin write failed",
          failedAt,
          lastError: message,
          updatedAt: failedAt
        })
        .where(inArray(deliveryReceipts.id, queuedReceipts.map((receipt) => receipt.id)))
        .run();
      this.db
        .update(deliveryBatches)
        .set({
          status: "failed",
          error: message,
          failedAt
        })
        .where(eq(deliveryBatches.id, batchId))
        .run();
      this.updateWorkspaceSessionRuntime(workspaceSessionId, {
        status: "error",
        processId: null,
        lastError: message
      });
    }

    return this.getSnapshot(session.groupId);
  }

  buildWorkspaceRecoveryHistory(workspaceSessionId: string): string {
    const session = this.db.select().from(workspaceSessions).where(eq(workspaceSessions.id, workspaceSessionId)).get();

    if (!session) {
      throw new Error(`Workspace session not found: ${workspaceSessionId}`);
    }

    if (session.archivedAt) {
      throw new Error(`Workspace session archived: ${workspaceSessionId}`);
    }

    const recoveryId = `recovery-${randomUUID()}`;
    const recoveryText = this.buildRecoveryBatch(recoveryId, session, Date.now());

    this.writeBatchFile(session.groupId, recoveryId, recoveryText);

    return recoveryText;
  }

  private buildUnreadBatch(
    batchId: string,
    session: typeof workspaceSessions.$inferSelect,
    queuedReceipts: Array<typeof deliveryReceipts.$inferSelect>,
    batchTime: number
  ): string {
    const group = this.db.select().from(groups).where(eq(groups.id, session.groupId)).get();
    const agent = this.db.select().from(agents).where(eq(agents.id, session.agentId)).get();
    const participant = session.participantId
      ? this.db.select().from(agentParticipants).where(eq(agentParticipants.id, session.participantId)).get()
      : undefined;
    const channelRows = this.db
      .select()
      .from(channels)
      .where(and(eq(channels.groupId, session.groupId), inArray(channels.id, queuedReceipts.map((receipt) => receipt.channelId))))
      .all();
    const messageRows = this.db
      .select()
      .from(messages)
      .where(inArray(messages.id, queuedReceipts.map((receipt) => receipt.messageId)))
      .all();
    const noteRows = this.db
      .select()
      .from(channelNotes)
      .where(
        and(
          eq(channelNotes.workspaceSessionId, session.id),
          inArray(channelNotes.channelId, queuedReceipts.map((receipt) => receipt.channelId))
        )
      )
      .all();
    const channelById = new Map(channelRows.map((channel) => [channel.id, channel]));
    const messageById = new Map(messageRows.map((message) => [message.id, message]));
    const noteByChannelId = new Map(noteRows.map((note) => [note.channelId, note.note]));
    const lines: string[] = [
      "--- AgentChat unread batch ---",
      "You have unread messages from AgentChat.",
      "",
      "These messages are grouped by channel. Read them as your latest channel updates, then decide whether to act, reply, create a subgroup, or stay silent.",
      "If any unread instruction clearly targets you, your alias, your role, or a work item assigned to you, first acknowledge receipt in that channel and say you will start. Then do the work. Do not call agc ready as a substitute for handling a targeted instruction.",
      "Instructions addressed to the whole channel also target you. Examples include: everyone, all agents, all members, the group, 大家, 各位, 所有人, 全体 agent, 群里的各位.",
      "",
      "AgentChat is an organization space, not the organizer. Natural-language project structure is meaningful context. If the user says one agent manages the project and other agents own backend, frontend, review, research, or any other role, understand that socially like a human project group. AgentChat will not provide separate role fields, task states, or assignment records.",
      "",
      "Important:",
      "To send any message, you must specify the target channel:",
      '  agc send --channel main "message"',
      '  agc send --channel <channel_id> "message"',
      "",
      `Group: ${group?.name ?? session.groupId}`,
      `Workspace: ${participant?.alias ?? agent?.displayName ?? session.agentId}`,
      `Workspace session: ${session.id}`,
      `Unread channels: ${new Set(queuedReceipts.map((receipt) => receipt.channelId)).size}`,
      `Unread messages: ${queuedReceipts.length}`,
      `Batch time: ${new Date(batchTime).toISOString()}`
    ];

    const receiptsByChannel = new Map<string, Array<typeof deliveryReceipts.$inferSelect>>();

    for (const receipt of queuedReceipts) {
      const bucket = receiptsByChannel.get(receipt.channelId) ?? [];
      bucket.push(receipt);
      receiptsByChannel.set(receipt.channelId, bucket);
    }

    for (const [channelId, receipts] of receiptsByChannel) {
      const channel = channelById.get(channelId);

      lines.push("", `## Channel: ${channel?.name ?? channelId}`, `Channel ID: ${channelId}`);

      if (channel?.parentChannelId) {
        lines.push(`Parent: ${channel.parentChannelId}`);
      }

      lines.push("Channel note:", noteByChannelId.get(channelId) ?? "(none)");

      receipts.forEach((receipt, index) => {
        const message = messageById.get(receipt.messageId);

        if (!message) {
          return;
        }

        lines.push(
          "",
          `[${index + 1}]`,
          `Message ID: ${message.id}`,
          `From: ${this.formatMessageSender(message)}`,
          `Time: ${new Date(message.createdAt).toISOString()}`,
          "",
          this.formatBatchBody(batchId, message, group?.projectPath ?? process.cwd())
        );
      });
    }

    lines.push("", "--- end AgentChat unread batch ---");

    return lines.join("\n");
  }

  private buildRecoveryBatch(
    batchId: string,
    session: typeof workspaceSessions.$inferSelect,
    batchTime: number
  ): string {
    const group = this.db.select().from(groups).where(eq(groups.id, session.groupId)).get();
    const agent = this.db.select().from(agents).where(eq(agents.id, session.agentId)).get();
    const participant = session.participantId
      ? this.db.select().from(agentParticipants).where(eq(agentParticipants.id, session.participantId)).get()
      : undefined;
    const visibleChannelIds = this.db
      .select()
      .from(channelMembers)
      .where(and(eq(channelMembers.memberType, "participant"), eq(channelMembers.memberId, session.participantId ?? session.agentId)))
      .all()
      .map((member) => member.channelId);
    const channelRows =
      visibleChannelIds.length > 0
        ? this.db
            .select()
            .from(channels)
            .where(and(eq(channels.groupId, session.groupId), inArray(channels.id, visibleChannelIds)))
            .orderBy(asc(channels.createdAt))
            .all()
        : [];
    const messageRows =
      channelRows.length > 0
        ? this.db
            .select()
            .from(messages)
            .where(and(eq(messages.groupId, session.groupId), inArray(messages.channelId, channelRows.map((channel) => channel.id))))
            .orderBy(asc(messages.createdAt))
            .all()
        : [];
    const noteRows =
      channelRows.length > 0
        ? this.db
            .select()
            .from(channelNotes)
            .where(and(eq(channelNotes.workspaceSessionId, session.id), inArray(channelNotes.channelId, channelRows.map((channel) => channel.id))))
            .all()
        : [];
    const receiptRows =
      messageRows.length > 0
        ? this.db
            .select()
            .from(deliveryReceipts)
            .where(and(eq(deliveryReceipts.workspaceSessionId, session.id), inArray(deliveryReceipts.messageId, messageRows.map((message) => message.id))))
            .all()
        : [];
    const noteByChannelId = new Map(noteRows.map((note) => [note.channelId, note.note]));
    const receiptByMessageId = new Map(receiptRows.map((receipt) => [receipt.messageId, receipt]));
    const messagesByChannel = new Map<string, Array<typeof messages.$inferSelect>>();

    for (const message of messageRows) {
      const bucket = messagesByChannel.get(message.channelId) ?? [];
      bucket.push(message);
      messagesByChannel.set(message.channelId, bucket);
    }

    const lines: string[] = [
      "--- AgentChat workspace restart recovery ---",
      "This workspace was restarted.",
      "",
      "The following is the full visible AgentChat project history for this workspace. This is recovery context, not new unread messages. Do not treat old messages as newly sent; use them to reconstruct project context, then decide whether to continue work, reply, create a subgroup, or stay silent.",
      "",
      "AgentChat is an organization space, not the organizer. Natural-language project structure is meaningful context. If the user says one agent manages the project and other agents own backend, frontend, review, research, or any other role, understand that socially like a human project group. AgentChat will not provide separate role fields, task states, or assignment records.",
      "",
      "Important:",
      "To send any message, you must specify the target channel:",
      '  agc send --channel main "message"',
      '  agc send --channel <channel_id> "message"',
      "",
      `Group: ${group?.name ?? session.groupId}`,
      `Workspace: ${participant?.alias ?? agent?.displayName ?? session.agentId}`,
      `Workspace session: ${session.id}`,
      `Visible channels: ${channelRows.length}`,
      `Visible messages: ${messageRows.length}`,
      `Recovery time: ${new Date(batchTime).toISOString()}`
    ];

    for (const channel of channelRows) {
      const channelMessages = messagesByChannel.get(channel.id) ?? [];

      lines.push("", `## Channel: ${channel.name}`, `Channel ID: ${channel.id}`);

      if (channel.parentChannelId) {
        lines.push(`Parent: ${channel.parentChannelId}`);
      }

      lines.push("Channel note:", noteByChannelId.get(channel.id) ?? "(none)");

      channelMessages.forEach((message, index) => {
        const receipt = receiptByMessageId.get(message.id);

        lines.push(
          "",
          `[${index + 1}]`,
          `Message ID: ${message.id}`,
          `From: ${this.formatMessageSender(message)}`,
          `Time: ${new Date(message.createdAt).toISOString()}`
        );

        if (receipt) {
          lines.push(`Delivery state for this workspace: ${this.formatRecoveryReceiptState(receipt.status)}`);
        }

        lines.push(
          "",
          this.formatBatchBody(batchId, message, group?.projectPath ?? process.cwd())
        );
      });
    }

    lines.push("", "--- end AgentChat workspace restart recovery ---");

    return lines.join("\n");
  }

  private formatRecoveryReceiptState(status: string): string {
    if (status === "queued") {
      return "unread/queued; this message may still arrive later through agc ready, and this recovery block does not mark it read";
    }

    if (status === "delivering") {
      return "delivery in progress when recovery was built";
    }

    if (status === "delivered") {
      return "read/delivered through terminal stdin before this recovery";
    }

    if (status === "failed") {
      return "failed delivery before this recovery; check AgentChat delivery detail for retry or skip";
    }

    if (status === "skipped") {
      return "skipped; this workspace history has an explicit gap for this message";
    }

    return status;
  }

  private formatSender(senderType: string, senderId: string): string {
    if (senderType === "user") {
      return "User";
    }

    if (senderType === "system") {
      return "System";
    }

    if (senderType === "participant") {
      const participant = this.db.select().from(agentParticipants).where(eq(agentParticipants.id, senderId)).get();

      return participant?.alias ?? senderId;
    }

    const agent = this.db.select().from(agents).where(eq(agents.id, senderId)).get();

    return agent?.displayName ?? senderId;
  }

  private formatMessageSender(message: typeof messages.$inferSelect): string {
    if (message.senderType === "user" || message.senderType === "system") {
      return this.formatSender(message.senderType, message.senderId);
    }

    return message.senderDisplayName ?? this.formatSender(message.senderType, message.senderId);
  }

  private formatBatchBody(batchId: string, message: typeof messages.$inferSelect, projectPath: string): string {
    if (message.body.length <= longMessageInlineChars) {
      return message.body;
    }

    const messageDir = join(projectPath, ".agentchat", "messages");
    const filePath = join(messageDir, `${message.id}.md`);

    mkdirSync(messageDir, { recursive: true });
    writeFileSync(filePath, message.body, "utf8");

    this.db
      .insert(messageBlobs)
      .values({
        id: `blob-${randomUUID()}`,
        messageId: message.id,
        batchId,
        kind: "long_body",
        filePath,
        mimeType: "text/markdown",
        byteSize: Buffer.byteLength(message.body, "utf8"),
        createdAt: Date.now()
      })
      .run();

    return [
      "This message is too long to inline.",
      "Full content is saved at:",
      filePath,
      "",
      "Summary:",
      `${message.body.slice(0, 300)}...`
    ].join("\n");
  }

  private formatWorkspaceDeliveryText(provider: string | undefined, batchText: string, batchFilePath: string): string {
    if (provider !== "hermes" && batchText.length <= longBatchInlineChars) {
      return batchText;
    }

    return [
      "--- AgentChat unread batch ---",
      "You have unread messages from AgentChat.",
      "",
      "The full unread batch is saved at:",
      batchFilePath,
      "",
      "Read that file before acting. Use cat/read_file or your provider's file-reading tool to inspect it, then follow the instructions in the batch.",
      "Do not claim the batch was unavailable merely because this terminal prompt only contains the file path.",
      "",
      "--- end AgentChat unread batch pointer ---"
    ].join("\n");
  }

  private writeBatchFile(groupId: string, batchId: string, batchText: string): string {
    const group = this.db.select().from(groups).where(eq(groups.id, groupId)).get();
    const projectPath = group?.projectPath ?? process.cwd();
    const batchDir = join(projectPath, ".agentchat", "batches");
    const filePath = join(batchDir, `${batchId}.md`);

    mkdirSync(batchDir, { recursive: true });
    writeFileSync(filePath, batchText, "utf8");

    this.db
      .insert(messageBlobs)
      .values({
        id: `blob-${randomUUID()}`,
        batchId,
        kind: "batch",
        filePath,
        mimeType: "text/markdown",
        byteSize: Buffer.byteLength(batchText, "utf8"),
        createdAt: Date.now()
      })
      .run();

    return filePath;
  }
}
