import Fastify from "fastify";
import type { FastifyInstance, FastifyRequest } from "fastify";

import type { CreateAgentMessageInput, CreateGroupInput, CreateMessageInput, CreateSubgroupInput } from "../shared/types";
import type { AgentChatRepository } from "./db/repository";

export interface LocalApiOptions {
  writeToWorkspace?: (workspaceSessionId: string, batchText: string) => void | Promise<void>;
}

interface WorkspaceHeaders {
  authorization?: string;
  "x-agentchat-agent-id"?: string;
  "x-agentchat-workspace-id"?: string;
  "x-agentchat-group-id"?: string;
}

function getWorkspaceIdentity(request: FastifyRequest): {
  agentId: string;
  groupId: string;
  workspaceSessionId: string;
} {
  const headers = request.headers as WorkspaceHeaders;
  const agentId = headers["x-agentchat-agent-id"];
  const groupId = headers["x-agentchat-group-id"];
  const workspaceSessionId = headers["x-agentchat-workspace-id"];
  const token = headers.authorization?.replace(/^Bearer\s+/i, "");

  if (!agentId || !groupId || !workspaceSessionId) {
    throw new Error("AgentChat workspace headers are required");
  }

  if (token !== `local-token-${workspaceSessionId}`) {
    throw new Error("Invalid AgentChat workspace token");
  }

  return {
    agentId,
    groupId,
    workspaceSessionId
  };
}

export function buildLocalApi(repository: AgentChatRepository, options: LocalApiOptions = {}): FastifyInstance {
  const app = Fastify({
    logger: false
  });

  app.get("/health", async () => ({
    ok: true,
    service: "agentchat-local-api"
  }));

  app.get<{ Querystring: { groupId?: string } }>("/snapshot", async (request) => repository.getSnapshot(request.query.groupId));

  app.post<{ Body: CreateGroupInput }>("/groups", async (request, reply) => {
    const body = request.body;

    if (!body?.name?.trim()) {
      return reply.code(400).send({ error: "name is required" });
    }

    return repository.createGroup({
      name: body.name.trim(),
      description: body.description?.trim() || undefined,
      projectPath: body.projectPath?.trim() || undefined
    });
  });

  app.get<{ Params: { groupId: string } }>("/groups/:groupId", async (request, reply) => {
    const group = repository.getGroup(request.params.groupId);

    if (!group) {
      return reply.code(404).send({ error: "Group not found" });
    }

    return group;
  });

  app.get<{ Params: { groupId: string } }>("/groups/:groupId/channels", async (request) =>
    repository.getChannels(request.params.groupId)
  );

  app.get<{ Params: { groupId: string } }>("/groups/:groupId/members", async (request) =>
    repository.getMembers(request.params.groupId)
  );

  app.post<{ Body: CreateMessageInput }>("/messages", async (request, reply) => {
    const body = request.body;

    if (!body?.groupId || !body.channelId || !body.body?.trim()) {
      return reply.code(400).send({ error: "groupId, channelId, and body are required" });
    }

    return repository.createUserMessage({
      groupId: body.groupId,
      channelId: body.channelId,
      body: body.body.trim()
    });
  });

  app.post<{ Body: Pick<CreateAgentMessageInput, "channelId" | "body"> }>("/agent/messages", async (request, reply) => {
    let identity: ReturnType<typeof getWorkspaceIdentity>;

    try {
      identity = getWorkspaceIdentity(request);
    } catch (error) {
      return reply.code(401).send({ error: error instanceof Error ? error.message : "Unauthorized" });
    }

    const body = request.body;

    if (!body?.channelId || !body.body?.trim()) {
      return reply.code(400).send({ error: "channelId and body are required" });
    }

    try {
      return repository.createAgentMessage({
        ...identity,
        channelId: body.channelId,
        body: body.body.trim()
      });
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "Agent message failed" });
    }
  });

  app.post<{ Body: Pick<CreateSubgroupInput, "name" | "memberAgentIds" | "message"> }>("/subgroups", async (request, reply) => {
    let identity: ReturnType<typeof getWorkspaceIdentity>;

    try {
      identity = getWorkspaceIdentity(request);
    } catch (error) {
      return reply.code(401).send({ error: error instanceof Error ? error.message : "Unauthorized" });
    }

    const body = request.body;

    if (!body?.name?.trim() || !Array.isArray(body.memberAgentIds) || !body.message?.trim()) {
      return reply.code(400).send({ error: "name, memberAgentIds, and message are required" });
    }

    try {
      return repository.createSubgroup({
        groupId: identity.groupId,
        creatorAgentId: identity.agentId,
        creatorWorkspaceSessionId: identity.workspaceSessionId,
        name: body.name.trim(),
        memberAgentIds: body.memberAgentIds,
        message: body.message.trim()
      });
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "Subgroup creation failed" });
    }
  });

  app.post<{ Params: { receiptId: string } }>("/delivery-receipts/:receiptId/skip", async (request, reply) => {
    try {
      return repository.skipDeliveryReceipt(request.params.receiptId);
    } catch (error) {
      return reply.code(404).send({ error: error instanceof Error ? error.message : "Delivery receipt not found" });
    }
  });

  app.post<{ Params: { receiptId: string } }>("/delivery-receipts/:receiptId/retry", async (request, reply) => {
    try {
      return repository.retryDeliveryReceipt(request.params.receiptId);
    } catch (error) {
      return reply.code(404).send({ error: error instanceof Error ? error.message : "Delivery receipt not found" });
    }
  });

  app.post<{ Params: { workspaceId: string } }>("/workspaces/:workspaceId/ready", async (request, reply) => {
    if (!options.writeToWorkspace) {
      return reply.code(503).send({ error: "Workspace stdin writer is not available" });
    }

    try {
      return await repository.deliverQueuedWorkspaceMessages(request.params.workspaceId, options.writeToWorkspace);
    } catch (error) {
      return reply.code(404).send({ error: error instanceof Error ? error.message : "Workspace not found" });
    }
  });

  app.get<{ Params: { workspaceId: string } }>("/workspaces/:workspaceId/inbox", async (request) =>
    repository.getInboxStatus(request.params.workspaceId)
  );

  app.get<{ Querystring: { workspaceSessionId?: string; channelId?: string } }>("/channel-notes", async (request, reply) => {
    if (!request.query.workspaceSessionId || !request.query.channelId) {
      return reply.code(400).send({ error: "workspaceSessionId and channelId are required" });
    }

    return repository.getChannelNote(request.query.workspaceSessionId, request.query.channelId);
  });

  app.put<{
    Body: { workspaceSessionId?: string; agentId?: string; channelId?: string; note?: string };
  }>("/channel-notes", async (request, reply) => {
    const body = request.body;

    if (!body?.workspaceSessionId || !body.agentId || !body.channelId || body.note === undefined) {
      return reply.code(400).send({ error: "workspaceSessionId, agentId, channelId, and note are required" });
    }

    return repository.setChannelNote(body.workspaceSessionId, body.agentId, body.channelId, body.note);
  });

  app.post<{
    Body: { workspaceSessionId?: string; agentId?: string; channelId?: string; note?: string };
  }>("/channel-notes/append", async (request, reply) => {
    const body = request.body;

    if (!body?.workspaceSessionId || !body.agentId || !body.channelId || !body.note?.trim()) {
      return reply.code(400).send({ error: "workspaceSessionId, agentId, channelId, and note are required" });
    }

    return repository.appendChannelNote(body.workspaceSessionId, body.agentId, body.channelId, body.note.trim());
  });

  app.delete<{ Querystring: { workspaceSessionId?: string; channelId?: string } }>("/channel-notes", async (request, reply) => {
    if (!request.query.workspaceSessionId || !request.query.channelId) {
      return reply.code(400).send({ error: "workspaceSessionId and channelId are required" });
    }

    return repository.clearChannelNote(request.query.workspaceSessionId, request.query.channelId);
  });

  return app;
}

export async function startLocalApi(
  repository: AgentChatRepository,
  options: LocalApiOptions = {}
): Promise<{ app: FastifyInstance; baseUrl: string }> {
  const app = buildLocalApi(repository, options);
  const address = await app.listen({ host: "127.0.0.1", port: 0 });

  return {
    app,
    baseUrl: address
  };
}
