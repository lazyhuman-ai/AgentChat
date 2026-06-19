import { and, asc, eq, inArray } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type {
  AgentChatSnapshot,
  CreateAgentMessageInput,
  CreateGroupInput,
  CreateMessageInput,
  CreateSubgroupInput,
  DeliveryReceiptView,
  MessageView
} from "../../shared/types";
import type { AgentChatDb } from "./database";
import {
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
const allowedSessionStatuses = new Set(["offline", "starting", "online", "unknown", "error"]);
const maxBatchMessages = 20;
const longMessageInlineChars = 4_000;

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

function mapSessionStatus(status: string | undefined): "offline" | "starting" | "online" | "unknown" | "error" {
  if (status && allowedSessionStatuses.has(status)) {
    return status as "offline" | "starting" | "online" | "unknown" | "error";
  }

  return "offline";
}

export class AgentChatRepository {
  constructor(private readonly db: AgentChatDb) {}

  getGroup(groupId: string) {
    return this.db.select().from(groups).where(eq(groups.id, groupId)).get();
  }

  getChannels(groupId: string) {
    return this.getSnapshot(groupId).channels.filter((channel) => channel.groupId === groupId);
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

  getWorkspaceSessionForAgent(groupId: string, agentId: string) {
    return this.db
      .select()
      .from(workspaceSessions)
      .where(and(eq(workspaceSessions.groupId, groupId), eq(workspaceSessions.agentId, agentId)))
      .get();
  }

  private requireWorkspaceSessionForAgent(groupId: string, agentId: string) {
    const session = this.getWorkspaceSessionForAgent(groupId, agentId);

    if (!session) {
      throw new Error(`Workspace session not found for ${groupId}/${agentId}`);
    }

    return session;
  }

  getWorkspaceLaunchInfo(agentId: string, groupId?: string) {
    const snapshot = this.getSnapshot(groupId);
    const agent = snapshot.agents.find((candidate) => candidate.id === agentId);
    const agentRow = this.db.select().from(agents).where(eq(agents.id, agentId)).get();
    const adapter = agentRow?.adapterConfigId
      ? this.db.select().from(adapterConfigs).where(eq(adapterConfigs.id, agentRow.adapterConfigId)).get()
      : undefined;
    const group = this.getGroup(snapshot.activeGroupId);
    const session = this.getWorkspaceSessionForAgent(snapshot.activeGroupId, agentId);

    if (!agent || !group || !session) {
      return undefined;
    }

    return {
      agentId: agent.id,
      agentName: agent.name,
      groupId: snapshot.activeGroupId,
      projectPath: group.projectPath ?? process.cwd(),
      agentCommand: adapter?.command,
      agentArgs: parseJsonArray(adapter?.argsJson),
      workspaceSessionId: session.id,
      terminalId: session.terminalId,
      cwd: group.projectPath ?? undefined
    };
  }

  getSnapshot(activeGroupId?: string): AgentChatSnapshot {
    const groupRows = this.db.select().from(groups).orderBy(asc(groups.createdAt)).all();
    const activeGroup = groupRows.find((group) => group.id === activeGroupId) ?? groupRows[0];

    if (!activeGroup) {
      throw new Error("AgentChat database has no groups. Seed data was not created.");
    }

    const channelRows = this.db
      .select()
      .from(channels)
      .where(eq(channels.groupId, activeGroup.id))
      .orderBy(asc(channels.createdAt))
      .all();
    const agentRows = this.db.select().from(agents).orderBy(asc(agents.createdAt)).all();
    const sessionRows = this.db
      .select()
      .from(workspaceSessions)
      .where(eq(workspaceSessions.groupId, activeGroup.id))
      .all();
    const receiptRows = this.db
      .select()
      .from(deliveryReceipts)
      .where(eq(deliveryReceipts.groupId, activeGroup.id))
      .all();
    const messageRows = this.db
      .select()
      .from(messages)
      .where(and(eq(messages.groupId, activeGroup.id), inArray(messages.channelId, channelRows.map((channel) => channel.id))))
      .orderBy(asc(messages.createdAt))
      .all();

    const agentById = new Map(agentRows.map((agent) => [agent.id, agent]));
    const sessionByAgent = new Map(sessionRows.map((session) => [session.agentId, session]));
    const receiptsByMessage = new Map<string, typeof receiptRows>();

    for (const receipt of receiptRows) {
      const bucket = receiptsByMessage.get(receipt.messageId) ?? [];
      bucket.push(receipt);
      receiptsByMessage.set(receipt.messageId, bucket);
    }

    const messagesView: MessageView[] = messageRows.map((message) => {
      const authorAgent = message.senderType === "agent" ? agentById.get(message.senderId) : undefined;

      return {
        id: message.id,
        groupId: message.groupId,
        channelId: message.channelId,
        author: authorAgent?.displayName ?? "Leileqi",
        authorInitials: authorAgent?.initials ?? "LQ",
        authorColor: authorAgent?.color ?? "#111827",
        source: message.sourceWorkspaceSessionId ? `via ${message.sourceWorkspaceSessionId.replace("ws-", "workspace #")}` : undefined,
        time: formatTime(message.createdAt) ?? "",
        body: message.body,
        receipts: (receiptsByMessage.get(message.id) ?? []).map((receipt) => {
          const agent = agentById.get(receipt.agentId);
          const session = sessionByAgent.get(receipt.agentId);

          return {
            id: receipt.id,
            agentId: receipt.agentId,
            agentName: agent?.displayName ?? receipt.agentId,
            workspace: session?.terminalId ?? receipt.workspaceSessionId,
            state: mapReceiptState(receipt.status),
            detail: receipt.reason ?? "queued for delivery",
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
        unread: receiptRows.filter((receipt) => receipt.channelId === channel.id && receipt.status === "queued").length
      })),
      agents: agentRows.map((agent) => {
        const session = sessionByAgent.get(agent.id);

        return {
          id: agent.id,
          name: agent.displayName,
          initials: agent.initials,
          color: agent.color,
          status: mapSessionStatus(session?.status),
          unread: receiptRows.filter((receipt) => receipt.agentId === agent.id && receipt.status === "queued").length,
          failed: receiptRows.filter((receipt) => receipt.agentId === agent.id && receipt.status === "failed").length,
          skipped: receiptRows.filter((receipt) => receipt.agentId === agent.id && receipt.status === "skipped").length,
          workspace: session?.terminalId ?? `workspace-${agent.id}`
        };
      }),
      messages: messagesView
    };
  }

  createUserMessage(input: CreateMessageInput): AgentChatSnapshot {
    const now = Date.now();
    const messageId = `msg-${randomUUID()}`;
    const channelAgentMembers = this.db
      .select()
      .from(channelMembers)
      .where(and(eq(channelMembers.channelId, input.channelId), eq(channelMembers.memberType, "agent")))
      .all();

    this.db
      .insert(messages)
      .values({
        id: messageId,
        groupId: input.groupId,
        channelId: input.channelId,
        senderType: "user",
        senderId: userId,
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
            agentId: member.memberId,
            workspaceSessionId: this.requireWorkspaceSessionForAgent(input.groupId, member.memberId).id,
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
    const agentRows = this.db.select().from(agents).orderBy(asc(agents.createdAt)).all();
    const adapterByAgent = new Map<string, string>();

    for (const agent of agentRows) {
      if (agent.adapterConfigId) {
        adapterByAgent.set(agent.id, agent.adapterConfigId);
      }
    }

    this.db
      .insert(groups)
      .values({
        id: groupId,
        name: input.name,
        description: input.description ?? "AgentChat project group.",
        projectPath: input.projectPath ?? process.cwd(),
        createdByUserId: userId,
        createdAt: now,
        updatedAt: now
      })
      .run();
    this.db
      .insert(groupMembers)
      .values([
        { groupId, memberType: "user", memberId: userId, role: "owner", joinedAt: now },
        ...agentRows.map((agent) => ({
          groupId,
          memberType: "agent",
          memberId: agent.id,
          role: "member",
          joinedAt: now
        }))
      ])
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
      .values([
        { channelId: mainChannelId, memberType: "user", memberId: userId, joinedAt: now },
        ...agentRows.map((agent) => ({
          channelId: mainChannelId,
          memberType: "agent",
          memberId: agent.id,
          joinedAt: now
        }))
      ])
      .run();
    this.db
      .insert(workspaceSessions)
      .values(
        agentRows.map((agent) => ({
          id: `ws-${groupId}-${agent.id}`,
          groupId,
          agentId: agent.id,
          adapterConfigId: adapterByAgent.get(agent.id) ?? `adapter-${agent.id}`,
          cwd: input.projectPath ?? process.cwd(),
          status: "offline",
          terminalId: `terminal-${groupId}-${agent.id}`,
          createdAt: now,
          updatedAt: now
        }))
      )
      .run();

    return this.getSnapshot(groupId);
  }

  createAgentMessage(input: CreateAgentMessageInput): AgentChatSnapshot {
    const session = this.getWorkspaceSession(input.workspaceSessionId);

    if (!session || session.agentId !== input.agentId || session.groupId !== input.groupId) {
      throw new Error("Workspace identity does not match the requested agent message");
    }

    const now = Date.now();
    const messageId = `msg-${randomUUID()}`;
    const channelAgentMembers = this.db
      .select()
      .from(channelMembers)
      .where(and(eq(channelMembers.channelId, input.channelId), eq(channelMembers.memberType, "agent")))
      .all();

    this.db
      .insert(messages)
      .values({
        id: messageId,
        groupId: input.groupId,
        channelId: input.channelId,
        senderType: "agent",
        senderId: input.agentId,
        sourceWorkspaceSessionId: input.workspaceSessionId,
        body: input.body,
        bodyFormat: "plain",
        createdAt: now
      })
      .run();

    const targetMembers = channelAgentMembers.filter((member) => member.memberId !== input.agentId);

    if (targetMembers.length > 0) {
      this.db
        .insert(deliveryReceipts)
        .values(
          targetMembers.map((member) => ({
            id: `receipt-${messageId}-${member.memberId}`,
            messageId,
            groupId: input.groupId,
            channelId: input.channelId,
            agentId: member.memberId,
            workspaceSessionId: this.requireWorkspaceSessionForAgent(input.groupId, member.memberId).id,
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

    if (!session || session.agentId !== input.creatorAgentId || session.groupId !== input.groupId) {
      throw new Error("Workspace identity does not match the subgroup creator");
    }

    const group = this.getGroup(input.groupId);

    if (!group) {
      throw new Error(`Group not found: ${input.groupId}`);
    }

    const mainChannel = this.db
      .select()
      .from(channels)
      .where(and(eq(channels.groupId, input.groupId), eq(channels.type, "main")))
      .get();

    if (!mainChannel) {
      throw new Error(`Main channel not found for group: ${input.groupId}`);
    }

    const requestedMemberIds = [...new Set(input.memberAgentIds.filter(Boolean))];
    const subgroupAgentIds = [...new Set([input.creatorAgentId, ...requestedMemberIds])];
    const parentAgentMembers = this.db
      .select()
      .from(channelMembers)
      .where(and(eq(channelMembers.channelId, mainChannel.id), eq(channelMembers.memberType, "agent")))
      .all();
    const allowedAgentIds = new Set(parentAgentMembers.map((member) => member.memberId));
    const invalidAgentIds = subgroupAgentIds.filter((agentId) => !allowedAgentIds.has(agentId));

    if (invalidAgentIds.length > 0) {
      throw new Error(`Subgroup members must already be parent group members: ${invalidAgentIds.join(", ")}`);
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
        createdByType: "agent",
        createdById: input.creatorAgentId,
        parentChannelId: mainChannel.id,
        createdAt: now
      })
      .run();

    this.db
      .insert(channelMembers)
      .values([
        { channelId, memberType: "user", memberId: userId, joinedAt: now },
        ...subgroupAgentIds.map((agentId) => ({
          channelId,
          memberType: "agent",
          memberId: agentId,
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
        senderType: "agent",
        senderId: input.creatorAgentId,
        sourceWorkspaceSessionId: input.creatorWorkspaceSessionId,
        body: input.message,
        bodyFormat: "plain",
        createdAt: now
      })
      .run();

    const targetAgentIds = subgroupAgentIds.filter((agentId) => agentId !== input.creatorAgentId);

    if (targetAgentIds.length > 0) {
      this.db
        .insert(deliveryReceipts)
        .values(
          targetAgentIds.map((agentId) => ({
            id: `receipt-${initialMessageId}-${agentId}`,
            messageId: initialMessageId,
            groupId: input.groupId,
            channelId,
            agentId,
            workspaceSessionId: this.requireWorkspaceSessionForAgent(input.groupId, agentId).id,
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
        body: `${this.formatSender("agent", input.creatorAgentId)} created subgroup #${input.name}.`,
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

    const queuedReceipts = this.db
      .select()
      .from(deliveryReceipts)
      .where(and(eq(deliveryReceipts.workspaceSessionId, workspaceSessionId), eq(deliveryReceipts.status, "queued")))
      .orderBy(asc(deliveryReceipts.createdAt))
      .limit(maxBatchMessages)
      .all();

    if (queuedReceipts.length === 0) {
      return this.getSnapshot(session.groupId);
    }

    const batchId = `batch-${randomUUID()}`;
    const now = Date.now();
    const batchText = this.buildUnreadBatch(batchId, session, queuedReceipts, now);
    const channelCount = new Set(queuedReceipts.map((receipt) => receipt.channelId)).size;
    const batchFilePath = this.writeBatchFile(session.groupId, batchId, batchText);

    this.db
      .insert(deliveryBatches)
      .values({
        id: batchId,
        workspaceSessionId,
        groupId: session.groupId,
        agentId: session.agentId,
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
        attemptCount: queuedReceipts[0].attemptCount + 1,
        batchId,
        updatedAt: now
      })
      .where(inArray(deliveryReceipts.id, queuedReceipts.map((receipt) => receipt.id)))
      .run();

    try {
      await writeToWorkspace(workspaceSessionId, `${batchText}\n`);

      const deliveredAt = Date.now();
      this.db
        .update(deliveryReceipts)
        .set({
          status: "delivered",
          reason: "delivered through terminal stdin",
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
    }

    return this.getSnapshot(session.groupId);
  }

  private buildUnreadBatch(
    batchId: string,
    session: typeof workspaceSessions.$inferSelect,
    queuedReceipts: Array<typeof deliveryReceipts.$inferSelect>,
    batchTime: number
  ): string {
    const group = this.db.select().from(groups).where(eq(groups.id, session.groupId)).get();
    const agent = this.db.select().from(agents).where(eq(agents.id, session.agentId)).get();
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
      "",
      "Important:",
      "To send any message, you must specify the target channel:",
      '  agc send --channel main "message"',
      '  agc send --channel <channel_id> "message"',
      "",
      `Group: ${group?.name ?? session.groupId}`,
      `Workspace: ${agent?.displayName ?? session.agentId}`,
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
          `From: ${this.formatSender(message.senderType, message.senderId)}`,
          `Time: ${new Date(message.createdAt).toISOString()}`,
          "",
          this.formatBatchBody(batchId, message, group?.projectPath ?? process.cwd())
        );
      });
    }

    lines.push("", "--- end AgentChat unread batch ---");

    return lines.join("\n");
  }

  private formatSender(senderType: string, senderId: string): string {
    if (senderType === "user") {
      return "User";
    }

    if (senderType === "system") {
      return "System";
    }

    const agent = this.db.select().from(agents).where(eq(agents.id, senderId)).get();

    return agent?.displayName ?? senderId;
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
