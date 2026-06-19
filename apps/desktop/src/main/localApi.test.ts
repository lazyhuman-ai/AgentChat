import { mkdtempSync, rmSync } from "node:fs";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it } from "vitest";

import { openAgentChatDatabase } from "./db/database";
import { AgentChatRepository } from "./db/repository";
import { seedDevelopmentData } from "./db/seed";
import { buildLocalApi } from "./localApi";

const execFileAsync = promisify(execFile);

function createApi(writeToWorkspace?: (workspaceSessionId: string, batchText: string) => void | Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "agentchat-api-"));
  const dbPath = join(dir, "agentchat.sqlite");
  const db = openAgentChatDatabase(dbPath);
  seedDevelopmentData(db, "/tmp/agentchat-api-project");
  const api = buildLocalApi(new AgentChatRepository(db), { writeToWorkspace });

  return {
    api,
    cleanup: () => rmSync(dir, { recursive: true, force: true })
  };
}

describe("Local AgentChat API", () => {
  it("serves snapshots and creates messages with delivery receipts", async () => {
    const { api, cleanup } = createApi();

    try {
      const health = await api.inject({ method: "GET", url: "/health" });
      expect(health.statusCode).toBe(200);

      const snapshotResponse = await api.inject({ method: "GET", url: "/snapshot" });
      const snapshot = snapshotResponse.json();
      expect(snapshot.messages).toHaveLength(3);

      const createResponse = await api.inject({
        method: "POST",
        url: "/messages",
        payload: {
          groupId: snapshot.activeGroupId,
          channelId: "main",
          body: "Local API smoke message."
        }
      });
      const nextSnapshot = createResponse.json();
      const created = nextSnapshot.messages.find((message: { body: string }) =>
        message.body.includes("Local API smoke message.")
      );

      expect(createResponse.statusCode).toBe(200);
      expect(created).toBeDefined();
      expect(created.receipts).toHaveLength(4);
      expect(created.receipts.every((receipt: { state: string }) => receipt.state === "unread")).toBe(true);
    } finally {
      await api.close();
      cleanup();
    }
  });

  it("creates project groups and serves group-scoped snapshots", async () => {
    const { api, cleanup } = createApi();

    try {
      const createResponse = await api.inject({
        method: "POST",
        url: "/groups",
        payload: {
          name: "API Created Project",
          projectPath: "/tmp/agentchat-api-created"
        }
      });
      const createdSnapshot = createResponse.json();
      const groupId = createdSnapshot.activeGroupId;

      expect(createResponse.statusCode).toBe(200);
      expect(createdSnapshot.projects).toHaveLength(2);
      expect(createdSnapshot.projects.find((project: { id: string }) => project.id === groupId)?.active).toBe(true);
      expect(createdSnapshot.channels).toHaveLength(1);
      expect(createdSnapshot.channels[0].name).toBe("main");

      const originalSnapshotResponse = await api.inject({
        method: "GET",
        url: "/snapshot?groupId=group-agentchat-product"
      });
      const originalSnapshot = originalSnapshotResponse.json();

      expect(originalSnapshot.activeGroupId).toBe("group-agentchat-product");
      expect(originalSnapshot.channels).toHaveLength(3);
    } finally {
      await api.close();
      cleanup();
    }
  });

  it("skips and retries a specific delivery receipt through receipt-scoped endpoints", async () => {
    const { api, cleanup } = createApi();

    try {
      const snapshotResponse = await api.inject({ method: "GET", url: "/snapshot" });
      const snapshot = snapshotResponse.json();
      const failedReceipt = snapshot.messages
        .flatMap((message: { receipts: Array<{ id: string; state: string }> }) => message.receipts)
        .find((receipt: { state: string }) => receipt.state === "failed");

      expect(failedReceipt).toBeDefined();

      const skipResponse = await api.inject({
        method: "POST",
        url: `/delivery-receipts/${failedReceipt.id}/skip`
      });
      const skippedSnapshot = skipResponse.json();
      const skippedReceipt = skippedSnapshot.messages
        .flatMap((message: { receipts: Array<{ id: string; state: string; detail: string }> }) => message.receipts)
        .find((receipt: { id: string }) => receipt.id === failedReceipt.id);

      expect(skipResponse.statusCode).toBe(200);
      expect(skippedReceipt.state).toBe("skipped");
      expect(skippedReceipt.detail).toContain("history has a gap");

      const retryResponse = await api.inject({
        method: "POST",
        url: `/delivery-receipts/${failedReceipt.id}/retry`
      });
      const retriedSnapshot = retryResponse.json();
      const retriedReceipt = retriedSnapshot.messages
        .flatMap((message: { receipts: Array<{ id: string; state: string; detail: string }> }) => message.receipts)
        .find((receipt: { id: string }) => receipt.id === failedReceipt.id);

      expect(retryResponse.statusCode).toBe(200);
      expect(retriedReceipt.state).toBe("unread");
      expect(retriedReceipt.detail).toBe("queued for retry");
    } finally {
      await api.close();
      cleanup();
    }
  });

  it("delivers queued messages through the workspace ready endpoint", async () => {
    let deliveredBatch = "";
    const { api, cleanup } = createApi((_workspaceSessionId, batchText) => {
      deliveredBatch = batchText;
    });

    try {
      const snapshotResponse = await api.inject({ method: "GET", url: "/snapshot" });
      const snapshot = snapshotResponse.json();

      await api.inject({
        method: "POST",
        url: "/messages",
        payload: {
          groupId: snapshot.activeGroupId,
          channelId: "main",
          body: "Ready endpoint smoke."
        }
      });

      const readyResponse = await api.inject({
        method: "POST",
        url: "/workspaces/ws-codex/ready"
      });
      const readySnapshot = readyResponse.json();
      const message = readySnapshot.messages.find((candidate: { body: string }) =>
        candidate.body.includes("Ready endpoint smoke.")
      );
      const codexReceipt = message.receipts.find((receipt: { agentId: string }) => receipt.agentId === "codex");

      expect(readyResponse.statusCode).toBe(200);
      expect(deliveredBatch).toContain("Ready endpoint smoke.");
      expect(codexReceipt.state).toBe("read");
    } finally {
      await api.close();
      cleanup();
    }
  });

  it("creates agent messages with workspace identity and does not deliver back to the sender", async () => {
    const { api, cleanup } = createApi();

    try {
      const response = await api.inject({
        method: "POST",
        url: "/agent/messages",
        headers: {
          authorization: "Bearer local-token-ws-codex",
          "x-agentchat-agent-id": "codex",
          "x-agentchat-group-id": "group-agentchat-product",
          "x-agentchat-workspace-id": "ws-codex"
        },
        payload: {
          channelId: "main",
          body: "Codex reporting through agc send."
        }
      });
      const snapshot = response.json();
      const message = snapshot.messages.find((candidate: { body: string }) =>
        candidate.body.includes("Codex reporting through agc send.")
      );

      expect(response.statusCode).toBe(200);
      expect(message.source).toBe("via workspace #codex");
      expect(message.receipts).toHaveLength(3);
      expect(message.receipts.some((receipt: { agentId: string }) => receipt.agentId === "codex")).toBe(false);
    } finally {
      await api.close();
      cleanup();
    }
  });

  it("stores and appends workspace channel notes", async () => {
    const { api, cleanup } = createApi();

    try {
      const setResponse = await api.inject({
        method: "PUT",
        url: "/channel-notes",
        payload: {
          workspaceSessionId: "ws-codex",
          agentId: "codex",
          channelId: "main",
          note: "Main user-facing project channel."
        }
      });
      const appendResponse = await api.inject({
        method: "POST",
        url: "/channel-notes/append",
        payload: {
          workspaceSessionId: "ws-codex",
          agentId: "codex",
          channelId: "main",
          note: "Report concise progress here."
        }
      });
      const note = appendResponse.json();

      expect(setResponse.statusCode).toBe(200);
      expect(appendResponse.statusCode).toBe(200);
      expect(note.note).toContain("Main user-facing project channel.");
      expect(note.note).toContain("Report concise progress here.");
    } finally {
      await api.close();
      cleanup();
    }
  });

  it("creates subgroups from workspace-authenticated agents", async () => {
    const { api, cleanup } = createApi();

    try {
      const response = await api.inject({
        method: "POST",
        url: "/subgroups",
        headers: {
          authorization: "Bearer local-token-ws-codex",
          "x-agentchat-agent-id": "codex",
          "x-agentchat-group-id": "group-agentchat-product",
          "x-agentchat-workspace-id": "ws-codex"
        },
        payload: {
          name: "cli-subgroup-smoke",
          memberAgentIds: ["claude"],
          message: "Claude, this is the initial subgroup message."
        }
      });
      const snapshot = response.json();

      expect(response.statusCode).toBe(200);

      const subgroup = snapshot.channels.find((channel: { name: string }) => channel.name === "cli-subgroup-smoke");
      const initialMessage = snapshot.messages.find(
        (message: { channelId: string; body: string }) =>
          message.channelId === subgroup.id && message.body.includes("initial subgroup message")
      );

      expect(subgroup.type).toBe("subgroup");
      expect(initialMessage.receipts).toHaveLength(1);
      expect(initialMessage.receipts[0].agentId).toBe("claude");
    } finally {
      await api.close();
      cleanup();
    }
  });

  it("accepts real agc CLI send and subgroup commands over the Local API", async () => {
    const { api, cleanup } = createApi();

    try {
      const address = await api.listen({ host: "127.0.0.1", port: 0 });
      const cliEnv = {
        ...process.env,
        AGENTCHAT_API_URL: address,
        AGENTCHAT_AUTH_TOKEN: "local-token-ws-codex",
        AGENTCHAT_WORKSPACE_ID: "ws-codex",
        AGENTCHAT_AGENT_ID: "codex",
        AGENTCHAT_GROUP_ID: "group-agentchat-product"
      };
      const cliPath = join(process.cwd(), "..", "agc", "dist", "index.js");

      await execFileAsync(process.execPath, [cliPath, "send", "--channel", "main", "CLI smoke from agc."], {
        env: cliEnv
      });
      await execFileAsync(
        process.execPath,
        [
          cliPath,
          "subgroup",
          "create",
          "--name",
          "cli-real-smoke",
          "--members",
          "claude",
          "--message",
          "Claude, this subgroup was created by the real agc CLI."
        ],
        {
          env: cliEnv
        }
      );

      const snapshotResponse = await api.inject({ method: "GET", url: "/snapshot" });
      const snapshot = snapshotResponse.json();
      const cliMessage = snapshot.messages.find((message: { body: string }) => message.body.includes("CLI smoke from agc."));
      const subgroup = snapshot.channels.find((channel: { name: string }) => channel.name === "cli-real-smoke");
      const subgroupMessage = snapshot.messages.find(
        (message: { channelId: string; body: string }) =>
          message.channelId === subgroup.id && message.body.includes("created by the real agc CLI")
      );

      expect(cliMessage.author).toBe("Codex");
      expect(cliMessage.receipts.some((receipt: { agentId: string }) => receipt.agentId === "codex")).toBe(false);
      expect(subgroup.type).toBe("subgroup");
      expect(subgroupMessage.receipts).toHaveLength(1);
      expect(subgroupMessage.receipts[0].agentId).toBe("claude");
    } finally {
      await api.close();
      cleanup();
    }
  });

  it("accepts real MCP tool calls over the same Local API path as agc", async () => {
    const { api, cleanup } = createApi();
    let client: Client | undefined;

    try {
      const address = await api.listen({ host: "127.0.0.1", port: 0 });
      client = new Client({ name: "agentchat-test-client", version: "0.0.0" });
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [join(process.cwd(), "..", "mcp-server", "dist", "index.js")],
        cwd: join(process.cwd(), "..", ".."),
        stderr: "pipe",
        env: {
          AGENTCHAT_API_URL: address,
          AGENTCHAT_AUTH_TOKEN: "local-token-ws-codex",
          AGENTCHAT_WORKSPACE_ID: "ws-codex",
          AGENTCHAT_AGENT_ID: "codex",
          AGENTCHAT_GROUP_ID: "group-agentchat-product"
        }
      });

      await client.connect(transport);
      await client.callTool({
        name: "agc_send_message",
        arguments: {
          channel_id: "main",
          text: "MCP smoke from agc_send_message."
        }
      });

      const snapshotResponse = await api.inject({ method: "GET", url: "/snapshot" });
      const snapshot = snapshotResponse.json();
      const mcpMessage = snapshot.messages.find((message: { body: string }) =>
        message.body.includes("MCP smoke from agc_send_message.")
      );

      expect(mcpMessage.author).toBe("Codex");
      expect(mcpMessage.receipts.some((receipt: { agentId: string }) => receipt.agentId === "codex")).toBe(false);
    } finally {
      await client?.close();
      await api.close();
      cleanup();
    }
  });
});
