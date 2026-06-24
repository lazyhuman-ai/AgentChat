import Fastify from "fastify";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  AddAgentParticipantInput,
  AgentChatSnapshot,
  CreateAgentDirectoryInput,
  CreateAgentMessageInput,
  CreateGroupInput,
  CreateMessageInput,
  CreateSubgroupInput
} from "../shared/types";
import type { AgentChatRepository } from "./db/repository";
import { buildProviderLaunchPlan, buildProviderResumePlan, findProviderExecutable, runProviderPreflight } from "./agent/providerAdapters";

export interface LocalApiOptions {
  writeToWorkspace?: (workspaceSessionId: string, batchText: string) => void | Promise<void>;
  readyDeliveryDelayMs?: number;
  attentionTimeoutMs?: number;
  onSnapshotChanged?: (snapshot: AgentChatSnapshot) => void;
}

type ProbeProvider = "codex" | "claude" | "hermes" | "opencode" | "custom";

interface WorkspaceHeaders {
  authorization?: string;
  "x-agentchat-agent-id"?: string;
  "x-agentchat-participant-id"?: string;
  "x-agentchat-workspace-id"?: string;
  "x-agentchat-group-id"?: string;
}

function getWorkspaceIdentity(request: FastifyRequest): {
  agentId: string;
  participantId?: string;
  groupId: string;
  workspaceSessionId: string;
} {
  const headers = request.headers as WorkspaceHeaders;
  const agentId = headers["x-agentchat-agent-id"];
  const participantId = headers["x-agentchat-participant-id"];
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
    participantId,
    groupId,
    workspaceSessionId
  };
}

export function buildLocalApi(repository: AgentChatRepository, options: LocalApiOptions = {}): FastifyInstance {
  const app = Fastify({
    logger: false
  });

  const deliverQueuedMessagesToReadyWorkspaces = async (groupId: string): Promise<AgentChatSnapshot | undefined> => {
    if (!options.writeToWorkspace) {
      return undefined;
    }

    let latestSnapshot: AgentChatSnapshot | undefined;

    for (const workspaceSessionId of repository.getReadyWorkspaceSessionIdsWithQueuedReceipts(groupId)) {
      latestSnapshot = await repository.deliverQueuedWorkspaceMessages(workspaceSessionId, options.writeToWorkspace);
      options.onSnapshotChanged?.(latestSnapshot);
    }

    return latestSnapshot;
  };

  app.addHook("onRequest", async (request, reply) => {
    reply.header("Access-Control-Allow-Origin", request.headers.origin ?? "*");
    reply.header("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
    reply.header(
      "Access-Control-Allow-Headers",
      "Content-Type,Authorization,X-AgentChat-Agent-Id,X-AgentChat-Participant-Id,X-AgentChat-Workspace-Id,X-AgentChat-Group-Id"
    );
    reply.header("Vary", "Origin");

    if (request.method === "OPTIONS") {
      return reply.code(204).send();
    }

    return undefined;
  });

  app.get("/health", async () => ({
    ok: true,
    service: "agentchat-local-api"
  }));

  app.get<{ Querystring: { groupId?: string } }>("/snapshot", async (request) => {
    repository.markStaleWorkspaceSessionsAttention(options.attentionTimeoutMs);

    return repository.getSnapshot(request.query.groupId);
  });

  app.get("/agents", async () => repository.getAgentDirectory());

  app.post<{ Body: { provider?: ProbeProvider; command?: string; args?: string[]; mode?: string } }>("/agents/probe", async (request, reply) => {
    try {
      return await probeAgentCli(request.body);
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "Agent probe failed" });
    }
  });

  app.post<{ Body: CreateAgentDirectoryInput }>("/agents", async (request, reply) => {
    try {
      return repository.createAgentDirectoryItem(request.body);
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "Agent save failed" });
    }
  });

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

  app.delete<{ Params: { groupId: string } }>("/groups/:groupId", async (request, reply) => {
    try {
      return repository.archiveGroup(request.params.groupId);
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "Project group delete failed" });
    }
  });

  app.get<{ Params: { groupId: string } }>("/groups/:groupId/channels", async (request) =>
    repository.getChannels(request.params.groupId)
  );

  app.delete<{ Params: { groupId: string; channelId: string } }>("/groups/:groupId/channels/:channelId", async (request, reply) => {
    try {
      return repository.archiveChannel(request.params.groupId, request.params.channelId);
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "Channel delete failed" });
    }
  });

  app.post<{ Params: { groupId: string; channelId: string; participantId: string } }>(
    "/groups/:groupId/channels/:channelId/members/:participantId",
    async (request, reply) => {
      try {
        return repository.addChannelMember(request.params.groupId, request.params.channelId, request.params.participantId);
      } catch (error) {
        return reply.code(400).send({ error: error instanceof Error ? error.message : "Channel member add failed" });
      }
    }
  );

  app.delete<{ Params: { groupId: string; channelId: string; participantId: string } }>(
    "/groups/:groupId/channels/:channelId/members/:participantId",
    async (request, reply) => {
      try {
        return repository.removeChannelMember(request.params.groupId, request.params.channelId, request.params.participantId);
      } catch (error) {
        return reply.code(400).send({ error: error instanceof Error ? error.message : "Channel member remove failed" });
      }
    }
  );

  app.get<{ Params: { workspaceId: string } }>("/workspaces/:workspaceId/channels", async (request, reply) => {
    let identity: ReturnType<typeof getWorkspaceIdentity>;

    try {
      identity = getWorkspaceIdentity(request);
    } catch (error) {
      return reply.code(401).send({ error: error instanceof Error ? error.message : "Unauthorized" });
    }

    if (identity.workspaceSessionId !== request.params.workspaceId) {
      return reply.code(403).send({ error: "Workspace may only list its own visible channels" });
    }

    try {
      return repository.getChannelsForWorkspace(request.params.workspaceId);
    } catch (error) {
      return reply.code(404).send({ error: error instanceof Error ? error.message : "Workspace not found" });
    }
  });

  app.get<{ Params: { groupId: string } }>("/groups/:groupId/members", async (request) =>
    repository.getMembers(request.params.groupId)
  );

  app.delete<{ Params: { groupId: string; participantId: string } }>("/groups/:groupId/participants/:participantId", async (request, reply) => {
    try {
      return repository.removeParticipantFromGroup(request.params.groupId, request.params.participantId);
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "Participant remove failed" });
    }
  });

  app.post<{ Params: { groupId: string }; Body: Omit<AddAgentParticipantInput, "groupId"> }>(
    "/groups/:groupId/participants",
    async (request, reply) => {
      const body = request.body;

      if (!body?.agentId || !body.alias?.trim()) {
        return reply.code(400).send({ error: "agentId and alias are required" });
      }

      try {
        return repository.addAgentParticipant({
          groupId: request.params.groupId,
          agentId: body.agentId,
          alias: body.alias.trim()
        });
      } catch (error) {
        return reply.code(400).send({ error: error instanceof Error ? error.message : "Participant creation failed" });
      }
    }
  );

  app.post<{ Body: CreateMessageInput }>("/messages", async (request, reply) => {
    const body = request.body;

    if (!body?.groupId || !body.channelId || !body.body?.trim()) {
      return reply.code(400).send({ error: "groupId, channelId, and body are required" });
    }

    const snapshot = repository.createUserMessage({
      groupId: body.groupId,
      channelId: body.channelId,
      body: body.body.trim()
    });

    return (await deliverQueuedMessagesToReadyWorkspaces(body.groupId)) ?? snapshot;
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
      const session = repository.getWorkspaceSession(identity.workspaceSessionId);
      const participantId =
        identity.participantId && identity.participantId !== identity.agentId
          ? identity.participantId
          : session?.participantId ?? identity.agentId;

      repository.createAgentMessage({
        ...identity,
        participantId,
        channelId: body.channelId,
        body: body.body.trim()
      });

      const snapshot = repository.recordWorkspaceActivity(identity.workspaceSessionId);

      return (await deliverQueuedMessagesToReadyWorkspaces(identity.groupId)) ?? snapshot;
    } catch (error) {
      return reply.code(400).send({ error: error instanceof Error ? error.message : "Agent message failed" });
    }
  });

  app.post<{ Body: Pick<CreateSubgroupInput, "name" | "memberAgentIds" | "memberParticipantIds" | "message"> }>(
    "/subgroups",
    async (request, reply) => {
      let identity: ReturnType<typeof getWorkspaceIdentity>;

      try {
        identity = getWorkspaceIdentity(request);
      } catch (error) {
        return reply.code(401).send({ error: error instanceof Error ? error.message : "Unauthorized" });
      }

      const body = request.body;

      if (!body?.name?.trim() || !body.message?.trim()) {
        return reply.code(400).send({ error: "name and message are required" });
      }

      try {
        const session = repository.getWorkspaceSession(identity.workspaceSessionId);
        const participantId =
          identity.participantId && identity.participantId !== identity.agentId
            ? identity.participantId
            : session?.participantId ?? undefined;

        repository.createSubgroup({
          groupId: identity.groupId,
          creatorAgentId: identity.agentId,
          creatorParticipantId: participantId,
          creatorWorkspaceSessionId: identity.workspaceSessionId,
          name: body.name.trim(),
          memberAgentIds: body.memberAgentIds ?? [],
          memberParticipantIds: body.memberParticipantIds ?? [],
          message: body.message.trim()
        });

        const snapshot = repository.recordWorkspaceActivity(identity.workspaceSessionId);

        return (await deliverQueuedMessagesToReadyWorkspaces(identity.groupId)) ?? snapshot;
      } catch (error) {
        return reply.code(400).send({ error: error instanceof Error ? error.message : "Subgroup creation failed" });
      }
    }
  );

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
      const delayMs = resolveReadyDeliveryDelayMs(repository, request.params.workspaceId, options.readyDeliveryDelayMs);

      if (delayMs > 0) {
        const session = repository.getWorkspaceSession(request.params.workspaceId);

        if (!session) {
          return reply.code(404).send({ error: "Workspace not found" });
        }

        const readySnapshot = repository.markWorkspaceReady(request.params.workspaceId);

        setTimeout(() => {
          void repository
            .deliverQueuedWorkspaceMessages(request.params.workspaceId, options.writeToWorkspace!)
            .then((snapshot) => {
              options.onSnapshotChanged?.(snapshot);
            })
            .catch((error) => {
              console.error("AgentChat deferred ready delivery failed", error);
            });
        }, delayMs);

        return readySnapshot;
      }

      const snapshot = await repository.deliverQueuedWorkspaceMessages(request.params.workspaceId, options.writeToWorkspace);

      options.onSnapshotChanged?.(snapshot);

      return snapshot;
    } catch (error) {
      return reply.code(404).send({ error: error instanceof Error ? error.message : "Workspace not found" });
    }
  });

  app.post<{ Params: { workspaceId: string }; Body: { note?: string } }>("/workspaces/:workspaceId/heartbeat", async (request, reply) => {
    let identity: ReturnType<typeof getWorkspaceIdentity>;

    try {
      identity = getWorkspaceIdentity(request);
    } catch (error) {
      return reply.code(401).send({ error: error instanceof Error ? error.message : "Unauthorized" });
    }

    if (identity.workspaceSessionId !== request.params.workspaceId) {
      return reply.code(403).send({ error: "Workspace heartbeat may only update its own session" });
    }

    try {
      return repository.recordWorkspaceActivity(request.params.workspaceId);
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

function resolveReadyDeliveryDelayMs(repository: AgentChatRepository, workspaceSessionId: string, configuredDelayMs: number | undefined): number {
  const delayMs = configuredDelayMs ?? 0;
  const provider = repository.getWorkspaceProvider(workspaceSessionId);

  if (provider === "hermes") {
    return Math.max(delayMs, 20_000);
  }

  return delayMs;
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

function findProbeExecutable(provider: ProbeProvider, command?: string): string {
  return findProviderExecutable(provider, command);
}

function runProbeCommand(
  command: string,
  args: string[],
  timeoutMs: number,
  options: { cwd?: string; env?: NodeJS.ProcessEnv; allowNonZero?: boolean } = {}
): Promise<{ stdout: string; stderr: string; error?: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      {
        cwd: options.cwd,
        timeout: timeoutMs,
        env: {
          ...process.env,
          ...options.env,
          ELECTRON_RUN_AS_NODE: undefined
        },
        maxBuffer: 1024 * 1024 * 4
      },
      (error, stdout, stderr) => {
        if (error) {
          if (options.allowNonZero) {
            resolve({ stdout, stderr, error: `${command} ${args.join(" ")} failed: ${stderr || error.message}` });
            return;
          }

          reject(new Error(`${command} ${args.join(" ")} failed: ${stderr || error.message}`));
          return;
        }

        resolve({ stdout, stderr });
      }
    );

    child.stdin?.end();
  });
}

async function probeAgentCli(input: { provider?: ProbeProvider; command?: string; args?: string[]; mode?: string } | undefined) {
  const provider = input?.provider ?? "codex";
  const mode = input?.mode ?? "tmux";
  const args = input?.args ?? [];
  const logs: string[] = [`probe provider=${provider}`, `mode=${mode}`];
  let command: string;

  try {
    command = findProbeExecutable(provider, input?.command);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);

    logs.push(`probe=failed: ${reason}`);

    return {
      ok: false,
      provider,
      command: input?.command?.trim() ?? "",
      args,
      version: "unknown",
      preflight: {
        ok: false,
        provider,
        reason,
        action:
          provider === "custom"
            ? "Configure a Custom CLI command that can run from this machine, then probe again."
            : `Install or configure the ${provider} CLI, or set an explicit command path, then probe again.`,
        logs
      },
      resume: {
        ok: false,
        reason
      },
      logs
    };
  }

  logs.push(`command=${command}`);
  const adapter = buildProbeAdapterDetails(provider, command, args);
  const versionArgs = provider === "custom" ? [...args, "--version"] : ["--version"];
  let versionResult: { stdout: string; stderr: string };

  try {
    versionResult = await runProbeCommand(command, versionArgs, 120_000);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);

    logs.push(`version=failed: ${reason}`);

    return {
      ok: false,
      provider,
      command,
      args,
      version: "unknown",
      adapter,
      preflight: {
        ok: false,
        provider,
        reason: `Provider CLI version check failed: ${reason}`,
        action: `Run \`${[command, ...versionArgs].join(" ")}\` in a terminal, fix the CLI installation or wrapper, then probe again.`,
        logs
      },
      resume: {
        ok: false,
        reason
      },
      logs
    };
  }

  const version = `${versionResult.stdout}${versionResult.stderr}`.trim().split(/\r?\n/).at(0) ?? "unknown";

  logs.push(`version=${version}`);

  const preflight = runProviderPreflight({ provider, command });

  logs.push(...preflight.logs);

  if (!preflight.ok) {
    return {
      ok: false,
      provider,
      command,
      args,
      version,
      adapter,
      preflight,
      resume: {
        ok: false,
        reason: preflight.reason
      },
      logs
    };
  }

  if (provider === "custom") {
    logs.push("resume=not-supported-for-custom");

    return {
      ok: true,
      provider,
      command,
      args,
      version,
      adapter,
      preflight,
      resume: {
        ok: true,
        reason: "Custom CLI probe verified command launch/version only. Resume semantics are owned by the custom adapter."
      },
      logs
    };
  }

  const resume = await runResumeProbe(provider, command, args, logs);

  if (!resume.ok && resume.reason) {
    logs.push(`resume-reason=${resume.reason}`);
  }

  return {
    ok: resume.ok,
    provider,
    command,
    args,
    version,
    adapter,
    preflight,
    resume,
    logs
  };
}

function buildProbeAdapterDetails(provider: ProbeProvider, command: string, args: string[]) {
  const projectPath = "<project_path>";
  const onboardingText = "<agentchat_onboarding>";
  const launch = buildProviderLaunchPlan({
    provider,
    command,
    args,
    externalSessionId: provider === "claude" ? "<workspace_external_session_id>" : undefined,
    onboardingText,
    onboardingFilePath: "<agentchat_onboarding_file>",
    projectPath,
    participantName: "<participant_alias>"
  });

  if (provider === "custom") {
    return {
      launch,
      resume: {
        provider,
        args: ["<adapter-owned-resume>"],
        summary: "Custom adapter resume semantics are owned by the custom command."
      }
    };
  }

  return {
    launch,
    resume: buildProviderResumePlan({
      provider,
      args,
      sessionId: "<session_id>",
      projectPath,
      prompt: "<agentchat_recovery_or_probe_prompt>"
    })
  };
}

async function runResumeProbe(
  provider: Exclude<ProbeProvider, "custom">,
  command: string,
  args: string[],
  logs: string[]
): Promise<{ ok: boolean; sessionId?: string; token: string; firstOutput: string; secondOutput: string; reason?: string; action?: string }> {
  const token = `agc-rp-${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const cwd = mkdtempSync(join(tmpdir(), `agentchat-probe-${provider}-`));
  const prompt1 = `Remember this exact non-secret probe phrase for the next turn: ${token}. Reply exactly: ${token}`;
  const prompt2 = "Reply exactly with the non-secret probe phrase I asked you to remember in the previous turn. Do not use any probe phrase from this message.";

  try {
    let result: Awaited<ReturnType<typeof runResumeProbe>>;

    if (provider === "codex") {
      result = await runCodexResumeProbe(command, args, cwd, token, prompt1, prompt2, logs);
    } else if (provider === "claude") {
      result = await runClaudeResumeProbe(command, args, cwd, token, prompt1, prompt2, logs);
    } else if (provider === "opencode") {
      result = await runOpenCodeResumeProbe(command, args, cwd, token, prompt1, prompt2, logs);
    } else {
      result = await runHermesResumeProbe(command, args, cwd, token, prompt1, prompt2, logs);
    }

    return result.ok ? result : { ...result, action: result.action ?? resumeProbeAction(provider, command) };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);

    logs.push(`resume=failed: ${reason}`);

    return {
      ok: false,
      token,
      firstOutput: "",
      secondOutput: "",
      reason,
      action: resumeProbeAction(provider, command)
    };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function resumeProbeAction(provider: ProbeProvider, command: string): string {
  return `Run the ${provider} resume probe command from the probe log, confirm \`${command}\` can preserve and resume the same session, then probe again.`;
}

function outputHasToken(output: string, token: string): boolean {
  return output.split(/\s+/).some((part) => part.replaceAll(/[^A-Za-z0-9-]/g, "") === token);
}

function formatResumeTokenFailure(provider: ProbeProvider, token: string, firstOutput: string, secondOutput: string): string {
  const firstHasToken = outputHasToken(firstOutput, token);
  const secondHasToken = outputHasToken(secondOutput, token);

  return [
    `${provider} resume output did not contain the remembered token`,
    `token=${token}`,
    `firstHasToken=${firstHasToken}`,
    `secondHasToken=${secondHasToken}`,
    `firstOutput=${snippet(firstOutput)}`,
    `secondOutput=${snippet(secondOutput)}`
  ].join("; ");
}

function snippet(value: string): string {
  const normalized = value.replaceAll(/\s+/g, " ").trim();

  return normalized.length > 500 ? `${normalized.slice(0, 500)}...` : normalized;
}

function parseJsonLines(value: string): Array<Record<string, unknown>> {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as Record<string, unknown>];
      } catch {
        return [];
      }
    });
}

function parseOpenCodeText(output: string): string {
  return parseJsonLines(output)
    .map((event) => {
      const part = event.part;

      if (part && typeof part === "object" && "text" in part) {
        return String((part as { text?: unknown }).text ?? "");
      }

      return "";
    })
    .filter(Boolean)
    .join("\n")
    .trim();
}

async function runCodexResumeProbe(
  command: string,
  args: string[],
  cwd: string,
  token: string,
  prompt1: string,
  prompt2: string,
  logs: string[]
) {
  const firstOutputPath = join(cwd, "codex-first.txt");
  const secondOutputPath = join(cwd, "codex-second.txt");
  const first = await runProbeCommand(
    command,
    [
      "exec",
      "--dangerously-bypass-approvals-and-sandbox",
      "--skip-git-repo-check",
      "--json",
      ...args,
      "--output-last-message",
      firstOutputPath,
      prompt1
    ],
    120_000,
    { cwd, allowNonZero: true }
  );
  const firstOutput = existsSync(firstOutputPath) ? readFileSync(firstOutputPath, "utf8") : first.stdout;
  const threadId = parseJsonLines(first.stdout).find((event) => typeof event.thread_id === "string")?.thread_id;

  if (!threadId || typeof threadId !== "string") {
    throw new Error(first.error ?? "Codex probe did not expose a thread_id");
  }

  const second = await runProbeCommand(
    command,
    buildProviderResumePlan({
      provider: "codex",
      args,
      sessionId: threadId,
      projectPath: cwd,
      prompt: prompt2,
      interactive: false,
      outputLastMessagePath: secondOutputPath
    }).args,
    120_000,
    { cwd, allowNonZero: true }
  );
  const secondOutput = existsSync(secondOutputPath) ? readFileSync(secondOutputPath, "utf8") : second.stdout;
  const ok = outputHasToken(firstOutput, token) && outputHasToken(secondOutput, token);

  logs.push(`resume=session ${threadId}`);
  if (first.error) {
    logs.push(`resume-warning:first-nonzero=${snippet(first.error)}`);
  }
  if (second.error) {
    logs.push(`resume-warning:second-nonzero=${snippet(second.error)}`);
  }
  logs.push(`resume=${ok ? "ok" : "failed-token-mismatch"}`);

  return {
    ok,
    sessionId: threadId,
    token,
    firstOutput,
    secondOutput,
    reason: ok ? undefined : first.error ?? second.error ?? formatResumeTokenFailure("codex", token, firstOutput, secondOutput)
  };
}

async function runClaudeResumeProbe(
  command: string,
  args: string[],
  cwd: string,
  token: string,
  prompt1: string,
  prompt2: string,
  logs: string[]
) {
  const sessionId = randomUUID();
  const first = await runProbeCommand(
    command,
    ["-p", "--permission-mode", "bypassPermissions", "--output-format", "json", "--session-id", sessionId, ...args, prompt1],
    120_000,
    { cwd }
  );
  const firstPayload = JSON.parse(first.stdout) as { result?: string };
  const firstOutput = String(firstPayload.result ?? first.stdout);
  const second = await runProbeCommand(
    command,
    buildProviderResumePlan({
      provider: "claude",
      args,
      sessionId,
      projectPath: cwd,
      prompt: prompt2,
      interactive: false
    }).args,
    120_000,
    { cwd }
  );
  const secondOutput = second.stdout;
  const ok = outputHasToken(firstOutput, token) && outputHasToken(secondOutput, token);

  logs.push(`resume=session ${sessionId}`);
  logs.push(`resume=${ok ? "ok" : "failed-token-mismatch"}`);

  return { ok, sessionId, token, firstOutput, secondOutput, reason: ok ? undefined : formatResumeTokenFailure("claude", token, firstOutput, secondOutput) };
}

async function runOpenCodeResumeProbe(
  command: string,
  args: string[],
  cwd: string,
  token: string,
  prompt1: string,
  prompt2: string,
  logs: string[]
) {
  const first = await runProbeCommand(
    command,
    ["run", "--format", "json", "--dangerously-skip-permissions", "--dir", cwd, ...args, prompt1],
    120_000,
    { cwd }
  );
  const events = parseJsonLines(first.stdout);
  const sessionId = events.find((event) => typeof event.sessionID === "string")?.sessionID;

  if (!sessionId || typeof sessionId !== "string") {
    throw new Error("OpenCode probe did not expose a sessionID");
  }

  const firstOutput = parseOpenCodeText(first.stdout);
  const second = await runProbeCommand(
    command,
    buildProviderResumePlan({
      provider: "opencode",
      args,
      sessionId,
      projectPath: cwd,
      prompt: prompt2,
      interactive: false
    }).args,
    120_000,
    { cwd }
  );
  const secondOutput = parseOpenCodeText(second.stdout);
  const ok = outputHasToken(firstOutput, token) && outputHasToken(secondOutput, token);

  logs.push(`resume=session ${sessionId}`);
  logs.push(`resume=${ok ? "ok" : "failed-token-mismatch"}`);

  return { ok, sessionId, token, firstOutput, secondOutput, reason: ok ? undefined : formatResumeTokenFailure("opencode", token, firstOutput, secondOutput) };
}

async function runHermesResumeProbe(
  command: string,
  args: string[],
  cwd: string,
  token: string,
  prompt1: string,
  prompt2: string,
  logs: string[]
) {
  const hermesPrompt1 = `Do not use tools or memory. ${prompt1}`;
  const hermesPrompt2 = "Reply exactly with your immediately previous assistant reply in this same resumed session. Do not explain.";
  const first = await runProbeCommand(command, ["chat", "--yolo", "-Q", ...args, "-q", hermesPrompt1], 120_000, { cwd });
  const firstOutput = first.stdout;
  const exportPath = join(cwd, "hermes-sessions.jsonl");

  await runProbeCommand(command, ["sessions", "export", exportPath], 120_000, { cwd });

  const sessionId = readFileSync(exportPath, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as { id?: string; messages?: Array<{ content?: string }> }];
      } catch {
        return [];
      }
    })
    .find((session) => session.messages?.some((message) => message.content?.includes(token)))?.id;

  if (!sessionId) {
    throw new Error("Hermes probe did not expose a session id");
  }

  const resumePlan = buildProviderResumePlan({
    provider: "hermes",
    args,
    sessionId,
    projectPath: cwd,
    prompt: hermesPrompt2,
    interactive: false
  });
  const second = await runProbeCommand(command, resumePlan.args, 120_000, { cwd });
  const secondOutput = second.stdout;
  const ok = outputHasToken(firstOutput, token) && outputHasToken(secondOutput, token);

  logs.push(`resume=session ${sessionId}`);
  logs.push(`resume-plan=${resumePlan.args.join(" ")}`);
  logs.push(`resume=${ok ? "ok" : "failed-resume-check"}`);

  return {
    ok,
    sessionId,
    token,
    firstOutput,
    secondOutput,
    reason: ok ? undefined : formatResumeTokenFailure("hermes", token, firstOutput, secondOutput)
  };
}
