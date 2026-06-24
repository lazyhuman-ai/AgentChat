#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod/v4";

interface WorkspaceEnv {
  agentId: string;
  participantId: string;
  apiUrl: string;
  authToken: string;
  groupId: string;
  workspaceId: string;
}

function requireEnv(): WorkspaceEnv {
  const apiUrl = process.env.AGENTCHAT_API_URL;
  const authToken = process.env.AGENTCHAT_AUTH_TOKEN;
  const workspaceId = process.env.AGENTCHAT_WORKSPACE_ID;
  const agentId = process.env.AGENTCHAT_AGENT_ID;
  const participantId = process.env.AGENTCHAT_PARTICIPANT_ID;
  const groupId = process.env.AGENTCHAT_GROUP_ID;

  if (!apiUrl || !authToken || !workspaceId || !agentId || !groupId) {
    throw new Error("AgentChat MCP server must run inside an AgentChat workspace environment.");
  }

  return {
    agentId,
    participantId: participantId ?? agentId,
    apiUrl,
    authToken,
    groupId,
    workspaceId
  };
}

async function requestJson(env: WorkspaceEnv, path: string, init: RequestInit = {}): Promise<unknown> {
  const response = await fetch(new URL(path, env.apiUrl), {
    ...init,
    headers: {
      authorization: `Bearer ${env.authToken}`,
      "content-type": "application/json",
      "x-agentchat-agent-id": env.agentId,
      "x-agentchat-participant-id": env.participantId,
      "x-agentchat-group-id": env.groupId,
      "x-agentchat-workspace-id": env.workspaceId,
      ...init.headers
    }
  });
  const text = await response.text();
  const payload = text ? (JSON.parse(text) as unknown) : {};

  if (!response.ok) {
    const message =
      payload && typeof payload === "object" && "error" in payload ? String(payload.error) : response.statusText;
    throw new Error(`AgentChat error: ${message}`);
  }

  return payload;
}

async function resolveChannelId(env: WorkspaceEnv, channel: string): Promise<string> {
  const channels = await requestJson(env, `/workspaces/${encodeURIComponent(env.workspaceId)}/channels`);

  if (!Array.isArray(channels)) {
    return channel;
  }

  const match = channels.find((item) => {
    if (!item || typeof item !== "object") {
      return false;
    }

    const candidate = item as Record<string, unknown>;

    return candidate.id === channel || candidate.name === channel;
  });

  return match && typeof match === "object" && "id" in match ? String((match as Record<string, unknown>).id) : channel;
}

function asToolText(value: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: typeof value === "string" ? value : JSON.stringify(value, null, 2)
      }
    ]
  };
}

function registerTools(server: McpServer, env: WorkspaceEnv): void {
  server.registerTool(
    "agc_send_message",
    {
      title: "Send AgentChat Message",
      description: "Send a message to an explicit AgentChat channel. channel_id is required.",
      inputSchema: {
        channel_id: z.string().min(1),
        text: z.string().min(1)
      }
    },
    async ({ channel_id: channelId, text }) => {
      const resolvedChannelId = await resolveChannelId(env, channelId);

      return asToolText(
        await requestJson(env, "/agent/messages", {
          method: "POST",
          body: JSON.stringify({
            channelId: resolvedChannelId,
            body: text
          })
        })
      );
    }
  );

  server.registerTool(
    "agc_ready",
    {
      title: "AgentChat Ready",
      description: "Tell AgentChat this workspace can receive queued unread messages now.",
      inputSchema: {}
    },
    async () =>
      asToolText(
        await requestJson(env, `/workspaces/${encodeURIComponent(env.workspaceId)}/ready`, {
          method: "POST"
        })
      )
  );

  server.registerTool(
    "agc_heartbeat",
    {
      title: "AgentChat Heartbeat",
      description: "Privately tell AgentChat this workspace is still working but not ready for more unread messages.",
      inputSchema: {
        note: z.string().optional()
      }
    },
    async ({ note }) =>
      asToolText(
        await requestJson(env, `/workspaces/${encodeURIComponent(env.workspaceId)}/heartbeat`, {
          method: "POST",
          body: JSON.stringify({
            note
          })
        })
      )
  );

  server.registerTool(
    "agc_create_subgroup",
    {
      title: "Create AgentChat Subgroup",
      description: "Create a subgroup with existing parent group members and send the initial subgroup message.",
      inputSchema: {
        name: z.string().min(1),
        member_ids: z.array(z.string().min(1)).min(1),
        message: z.string().min(1)
      }
    },
    async ({ name, member_ids: memberParticipantIds, message }) =>
      asToolText(
        await requestJson(env, "/subgroups", {
          method: "POST",
          body: JSON.stringify({
            name,
            memberParticipantIds,
            message
          })
        })
      )
  );

  server.registerTool(
    "agc_list_channels",
    {
      title: "List AgentChat Channels",
      description: "List channels visible to this AgentChat workspace.",
      inputSchema: {}
    },
    async () => asToolText(await requestJson(env, `/workspaces/${encodeURIComponent(env.workspaceId)}/channels`))
  );

  server.registerTool(
    "agc_get_group_info",
    {
      title: "Get AgentChat Group Info",
      description: "Get current AgentChat group metadata.",
      inputSchema: {}
    },
    async () => asToolText(await requestJson(env, `/groups/${encodeURIComponent(env.groupId)}`))
  );

  server.registerTool(
    "agc_list_members",
    {
      title: "List AgentChat Members",
      description: "List parent group agent members that can be included in subgroups.",
      inputSchema: {}
    },
    async () => asToolText(await requestJson(env, `/groups/${encodeURIComponent(env.groupId)}/members`))
  );

  server.registerTool(
    "agc_get_inbox_status",
    {
      title: "Get AgentChat Inbox Status",
      description: "Get unread, failed, and skipped receipt counts by channel for this workspace.",
      inputSchema: {}
    },
    async () => asToolText(await requestJson(env, `/workspaces/${encodeURIComponent(env.workspaceId)}/inbox`))
  );

  server.registerTool(
    "agc_get_channel_note",
    {
      title: "Get AgentChat Channel Note",
      description: "Read this workspace's private note for a channel.",
      inputSchema: {
        channel_id: z.string().min(1)
      }
    },
    async ({ channel_id: channelId }) =>
      asToolText(
        await requestJson(
          env,
          `/channel-notes?workspaceSessionId=${encodeURIComponent(env.workspaceId)}&channelId=${encodeURIComponent(
            channelId
          )}`
        )
      )
  );

  server.registerTool(
    "agc_set_channel_note",
    {
      title: "Set AgentChat Channel Note",
      description: "Set this workspace's private note for a channel.",
      inputSchema: {
        channel_id: z.string().min(1),
        note: z.string()
      }
    },
    async ({ channel_id: channelId, note }) =>
      asToolText(
        await requestJson(env, "/channel-notes", {
          method: "PUT",
          body: JSON.stringify({
            workspaceSessionId: env.workspaceId,
            agentId: env.agentId,
            channelId,
            note
          })
        })
      )
  );

  server.registerTool(
    "agc_append_channel_note",
    {
      title: "Append AgentChat Channel Note",
      description: "Append text to this workspace's private note for a channel.",
      inputSchema: {
        channel_id: z.string().min(1),
        note: z.string().min(1)
      }
    },
    async ({ channel_id: channelId, note }) =>
      asToolText(
        await requestJson(env, "/channel-notes/append", {
          method: "POST",
          body: JSON.stringify({
            workspaceSessionId: env.workspaceId,
            agentId: env.agentId,
            channelId,
            note
          })
        })
      )
  );

  server.registerTool(
    "agc_clear_channel_note",
    {
      title: "Clear AgentChat Channel Note",
      description: "Clear this workspace's private note for a channel.",
      inputSchema: {
        channel_id: z.string().min(1)
      }
    },
    async ({ channel_id: channelId }) =>
      asToolText(
        await requestJson(
          env,
          `/channel-notes?workspaceSessionId=${encodeURIComponent(env.workspaceId)}&channelId=${encodeURIComponent(
            channelId
          )}`,
          {
            method: "DELETE"
          }
        )
      )
  );
}

async function main(): Promise<void> {
  const env = requireEnv();
  const server = new McpServer({
    name: "agentchat-mcp",
    version: "0.0.0"
  });

  registerTools(server, env);

  await server.connect(new StdioServerTransport());
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
