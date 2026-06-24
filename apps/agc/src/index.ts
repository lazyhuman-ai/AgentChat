#!/usr/bin/env node

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import readline from "node:readline";

interface WorkspaceEnv {
  agentId: string;
  participantId: string;
  apiUrl: string;
  authToken: string;
  groupId: string;
  workspaceId: string;
}

type JsonValue = Record<string, unknown> | unknown[];

function requireEnv(): WorkspaceEnv {
  const apiUrl = process.env.AGENTCHAT_API_URL;
  const authToken = process.env.AGENTCHAT_AUTH_TOKEN;
  const workspaceId = process.env.AGENTCHAT_WORKSPACE_ID;
  const agentId = process.env.AGENTCHAT_AGENT_ID;
  const participantId = process.env.AGENTCHAT_PARTICIPANT_ID;
  const groupId = process.env.AGENTCHAT_GROUP_ID;

  if (!apiUrl || !authToken || !workspaceId || !agentId || !groupId) {
    throw new Error(
      "AgentChat environment is missing. Open this command inside an AgentChat workspace terminal."
    );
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

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function readOption(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);

  if (index === -1) {
    return undefined;
  }

  return args[index + 1];
}

function positional(args: string[]): string[] {
  const values: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];

    if (value.startsWith("--")) {
      index += 1;
      continue;
    }

    values.push(value);
  }

  return values;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];

  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }

  return Buffer.concat(chunks).toString("utf8");
}

async function requestJson(env: WorkspaceEnv, path: string, init: RequestInit = {}): Promise<unknown> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${env.authToken}`,
    "x-agentchat-agent-id": env.agentId,
    "x-agentchat-participant-id": env.participantId,
    "x-agentchat-group-id": env.groupId,
    "x-agentchat-workspace-id": env.workspaceId,
    ...(init.headers as Record<string, string> | undefined)
  };

  if (init.body) {
    headers["content-type"] = "application/json";
  }

  const response = await fetch(new URL(path, env.apiUrl), {
    ...init,
    headers
  });
  const text = await response.text();
  const payload = text ? (JSON.parse(text) as unknown) : {};

  if (!response.ok) {
    const message =
      payload && typeof payload === "object" && "error" in payload ? String(payload.error) : response.statusText;
    throw new Error(`AgentChat error (${response.status} ${path}): ${message}`);
  }

  return payload;
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function printList(items: unknown, formatter: (item: Record<string, unknown>) => string): void {
  if (!Array.isArray(items)) {
    printJson(items);
    return;
  }

  for (const item of items) {
    if (item && typeof item === "object") {
      process.stdout.write(`${formatter(item as Record<string, unknown>)}\n`);
    }
  }
}

async function send(env: WorkspaceEnv, args: string[]): Promise<void> {
  const channelIdInput = readOption(args, "--channel");

  if (!channelIdInput) {
    throw new Error("AgentChat error: --channel is required. Use `agc channels` to list available channels.");
  }

  const filePath = readOption(args, "--file");
  const body = hasFlag(args, "--stdin")
    ? await readStdin()
    : filePath
      ? await readFile(filePath, "utf8")
      : positional(args).join(" ");

  if (!body.trim()) {
    throw new Error("AgentChat error: message body is required.");
  }

  const channelId = await resolveChannelId(env, channelIdInput);

  await requestJson(env, "/agent/messages", {
    method: "POST",
    body: JSON.stringify({
      channelId,
      body
    })
  });

  process.stdout.write(`Sent to ${channelId}\n`);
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

async function ready(env: WorkspaceEnv): Promise<void> {
  await requestJson(env, `/workspaces/${encodeURIComponent(env.workspaceId)}/ready`, {
    method: "POST"
  });
  process.stdout.write("AgentChat ready acknowledged. Queued unread messages will be delivered when the workspace can receive them.\n");
}

async function heartbeat(env: WorkspaceEnv, args: string[]): Promise<void> {
  const note = positional(args).join(" ").trim();

  await requestJson(env, `/workspaces/${encodeURIComponent(env.workspaceId)}/heartbeat`, {
    method: "POST",
    body: JSON.stringify({
      note: note || undefined
    })
  });
  process.stdout.write("AgentChat heartbeat recorded. Call agc ready when this workspace can receive unread messages.\n");
}

async function channels(env: WorkspaceEnv, args: string[]): Promise<void> {
  const result = await requestJson(env, `/workspaces/${encodeURIComponent(env.workspaceId)}/channels`);

  if (hasFlag(args, "--json")) {
    printJson(result);
    return;
  }

  process.stdout.write("Available channels:\n");
  printList(result, (channel) => `- ${String(channel.id)}: ${String(channel.name)}`);
}

async function group(env: WorkspaceEnv, args: string[]): Promise<void> {
  const subcommand = args[0];

  if (subcommand !== "info") {
    throw new Error("Usage: agc group info [--json]");
  }

  const result = await requestJson(env, `/groups/${encodeURIComponent(env.groupId)}`);

  if (hasFlag(args, "--json")) {
    printJson(result);
    return;
  }

  const info = result as Record<string, unknown>;
  process.stdout.write(`Group: ${String(info.name)}\n`);
  process.stdout.write(`Group ID: ${String(info.id)}\n`);
  process.stdout.write(`Project path: ${String(info.projectPath ?? "")}\n`);
}

async function members(env: WorkspaceEnv, args: string[]): Promise<void> {
  const result = await requestJson(env, `/groups/${encodeURIComponent(env.groupId)}/members`);

  if (hasFlag(args, "--json")) {
    printJson(result);
    return;
  }

  process.stdout.write("Members:\n");
  printList(result, (member) => `- ${String(member.id)}: ${String(member.name)}`);
}

async function inbox(env: WorkspaceEnv, args: string[]): Promise<void> {
  const result = await requestJson(env, `/workspaces/${encodeURIComponent(env.workspaceId)}/inbox`);

  if (hasFlag(args, "--json")) {
    printJson(result);
    return;
  }

  const items = Array.isArray(result) ? result : [];

  if (items.length === 0) {
    process.stdout.write("Inbox is clear.\n");
    return;
  }

  process.stdout.write("Inbox:\n");
  printList(items, (item) => {
    return `- ${String(item.channelName)}: ${String(item.queued)} unread, ${String(item.failed)} failed, ${String(
      item.skipped
    )} skipped`;
  });
}

async function channelNote(env: WorkspaceEnv, args: string[]): Promise<void> {
  const [, action, ...rest] = args;
  const channelId = readOption(rest, "--channel");

  if (!channelId) {
    throw new Error("AgentChat error: --channel is required for channel note commands.");
  }

  if (action === "get") {
    const result = (await requestJson(
      env,
      `/channel-notes?workspaceSessionId=${encodeURIComponent(env.workspaceId)}&channelId=${encodeURIComponent(channelId)}`
    )) as JsonValue;
    printJson(result);
    return;
  }

  if (action === "set" || action === "append") {
    const note = positional(rest).join(" ");

    if (!note.trim()) {
      throw new Error("AgentChat error: note text is required.");
    }

    const path = action === "append" ? "/channel-notes/append" : "/channel-notes";
    const method = action === "append" ? "POST" : "PUT";
    const result = await requestJson(env, path, {
      method,
      body: JSON.stringify({
        workspaceSessionId: env.workspaceId,
        agentId: env.agentId,
        channelId,
        note
      })
    });

    printJson(result);
    return;
  }

  if (action === "clear") {
    const result = await requestJson(
      env,
      `/channel-notes?workspaceSessionId=${encodeURIComponent(env.workspaceId)}&channelId=${encodeURIComponent(channelId)}`,
      {
        method: "DELETE"
      }
    );
    printJson(result);
    return;
  }

  throw new Error("Usage: agc channel note <get|set|append|clear> --channel <channel_id> [text]");
}

function readRepeatedOption(args: string[], flag: string): string[] {
  const values: string[] = [];

  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== flag) {
      continue;
    }

    index += 1;

    while (index < args.length && !args[index].startsWith("--")) {
      values.push(args[index]);
      index += 1;
    }

    index -= 1;
  }

  return values;
}

async function subgroup(env: WorkspaceEnv, args: string[]): Promise<void> {
  const subcommand = args[0];

  if (subcommand !== "create") {
    throw new Error('Usage: agc subgroup create --name "Name" --members participant_a participant_b --message "Context..."');
  }

  const name = readOption(args, "--name");
  const message = readOption(args, "--message");
  const memberValues = readRepeatedOption(args, "--members");
  const memberParticipantIds = memberValues.flatMap((value) =>
    value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean)
  );

  if (!name?.trim()) {
    throw new Error("AgentChat error: --name is required for subgroup creation.");
  }

  if (memberParticipantIds.length === 0) {
    throw new Error("AgentChat error: --members is required for subgroup creation.");
  }

  if (!message?.trim()) {
    throw new Error("AgentChat error: --message is required. It is the first message other subgroup members receive.");
  }

  const result = await requestJson(env, "/subgroups", {
    method: "POST",
    body: JSON.stringify({
      name,
      memberParticipantIds,
      message
    })
  });

  const snapshot = result as { channels?: Array<{ id: string; name: string }> };
  const channel = snapshot.channels?.find((candidate) => candidate.name === name);

  process.stdout.write(`Created subgroup ${channel?.id ?? name}\n`);
}

interface BatchMessage {
  body: string;
  channelId: string;
  from: string;
}

const silentReply = "AGENTCHAT_SILENT";

function normalize(value: string): string {
  return value.toLowerCase().replaceAll(/\s+/g, " ").trim();
}

function extractRequestedReply(message: string, env: WorkspaceEnv): string | undefined {
  const agentName = process.env.AGENTCHAT_AGENT_NAME ?? env.agentId;
  const names = [agentName, env.agentId, `@${env.agentId}`].map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));

  for (const name of names) {
    const pattern = new RegExp(
      `${name}[^\\n;；]*(?:reply exactly|respond exactly|回复完全|准确回复)\\s*[:：]?\\s*([^\\n;；]+)`,
      "i"
    );
    const match = message.match(pattern);

    if (match?.[1]?.trim()) {
      return match[1].trim();
    }
  }

  return undefined;
}

function parseUnreadBatch(batchText: string): BatchMessage[] {
  const messages: BatchMessage[] = [];
  const lines = batchText.split(/\r?\n/);
  let channelId = "";
  let from = "";
  let collectingBody = false;
  let bodyLines: string[] = [];

  const flush = () => {
    if (channelId && from && bodyLines.length > 0) {
      messages.push({
        body: bodyLines.join("\n").trim(),
        channelId,
        from
      });
    }

    from = "";
    collectingBody = false;
    bodyLines = [];
  };

  for (const line of lines) {
    if (line.startsWith("## Channel: ")) {
      flush();
      continue;
    }

    if (line.startsWith("Channel ID: ")) {
      flush();
      channelId = line.slice("Channel ID: ".length).trim();
      continue;
    }

    if (/^\[\d+\]$/.test(line.trim())) {
      flush();
      continue;
    }

    if (line.startsWith("From: ")) {
      from = line.slice("From: ".length).trim();
      collectingBody = false;
      bodyLines = [];
      continue;
    }

    if (line.startsWith("Time: ")) {
      collectingBody = false;
      continue;
    }

    if (from && line.trim() === "") {
      collectingBody = true;
      continue;
    }

    if (collectingBody && !line.startsWith("--- end AgentChat unread batch ---")) {
      bodyLines.push(line);
    }
  }

  flush();

  return messages;
}

function messageMentionsCurrentAgent(message: BatchMessage, env: WorkspaceEnv): boolean {
  const agentName = process.env.AGENTCHAT_AGENT_NAME ?? env.agentId;
  const names = [agentName, env.agentId, `@${env.agentId}`]
    .map((name) => name.trim())
    .filter(Boolean)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));

  return names.some((name) => new RegExp(`(^|[^\\p{L}\\p{N}_-])${name}($|[^\\p{L}\\p{N}_-])`, "iu").test(message.body));
}

function looksActionableInstruction(message: BatchMessage): boolean {
  return /(?:请|需要|负责|接手|开始|去|做|实现|修复|检查|调研|设计|完成|创建|写|开发|验收|协调|分配|确认|please|should|create|build|implement|fix|check|research|design|start|own|coordinate|review)/i.test(
    message.body
  );
}

function shouldAcknowledgeInstruction(message: BatchMessage, env: WorkspaceEnv): boolean {
  return !extractRequestedReply(message.body, env) && messageMentionsCurrentAgent(message, env) && looksActionableInstruction(message);
}

function shouldHandleRealAgentMessage(message: BatchMessage, env: WorkspaceEnv): boolean {
  const sender = normalize(message.from);

  if (sender === "system") {
    return false;
  }

  if (sender === "user") {
    return true;
  }

  return true;
}

async function sendAgentMessage(env: WorkspaceEnv, channelId: string, body: string): Promise<void> {
  await requestJson(env, "/agent/messages", {
    method: "POST",
    body: JSON.stringify({
      channelId,
      body
    })
  });
}

type RealAgentProvider = "codex" | "claude" | "hermes" | "opencode";

function providerFromArgs(args: string[], env: WorkspaceEnv): RealAgentProvider {
  const provider = readOption(args, "--provider") ?? env.agentId;

  if (provider === "claude_code") {
    return "claude";
  }

  if (provider === "codex" || provider === "claude" || provider === "hermes" || provider === "opencode") {
    return provider;
  }

  throw new Error(`AgentChat error: unsupported real agent provider: ${provider}`);
}

function homePath(...parts: string[]): string {
  return join(homedir(), ...parts);
}

function executableCandidates(provider: RealAgentProvider): string[] {
  const pathCandidates = (process.env.PATH ?? "")
    .split(":")
    .filter(Boolean)
    .map((dir) => join(dir, provider === "claude" ? "claude" : provider));
  const nvmBinCandidates: string[] = [];
  const nvmVersionsDir = homePath(".nvm", "versions", "node");

  if (existsSync(nvmVersionsDir)) {
    for (const version of readdirSync(nvmVersionsDir).sort().reverse()) {
      nvmBinCandidates.push(join(nvmVersionsDir, version, "bin", provider === "claude" ? "claude" : provider));
    }
  }

  if (provider === "codex") {
    return ["/Applications/Codex.app/Contents/Resources/codex", ...nvmBinCandidates, ...pathCandidates];
  }

  if (provider === "hermes") {
    return [homePath(".local", "bin", "hermes"), ...nvmBinCandidates, ...pathCandidates];
  }

  return [...nvmBinCandidates, ...pathCandidates];
}

function findExecutable(provider: RealAgentProvider): string {
  const command = executableCandidates(provider).find((candidate) => existsSync(candidate));

  if (!command) {
    throw new Error(`AgentChat error: real ${provider} CLI was not found on PATH or known install locations.`);
  }

  return command;
}

async function runCli(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number }
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }

      settled = true;
      child.kill("SIGTERM");
      reject(new Error(`Real agent CLI timed out: ${command} ${args.slice(0, 2).join(" ")}`));
    }, options.timeout);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (error) => {
      if (settled) {
        return;
      }

      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on("exit", (code, signal) => {
      if (settled) {
        return;
      }

      settled = true;
      clearTimeout(timer);

      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(
          new Error(
            `Real agent CLI failed (${command}) with ${signal ? `signal ${signal}` : `exit code ${String(code)}`}:\n${stderr || stdout}`
          )
        );
      }
    });
    child.stdin.end();
  });
}

function buildRealAgentPrompt(env: WorkspaceEnv, message: BatchMessage, recentHistory: string[]): string {
  const agentName = process.env.AGENTCHAT_AGENT_NAME ?? env.agentId;
  const requested = extractRequestedReply(message.body, env);

  if (requested) {
    return `You are ${agentName}, a real CLI agent responding inside AgentChat.

The user explicitly requested that ${agentName} reply with an exact message.

Output exactly this message and nothing else:
${requested}`;
  }

  return `You are ${agentName}, a real CLI agent participating in AgentChat.

AgentChat is an AI Slack/Discord project group. The text below is a channel message from ${message.from} in channel ${message.channelId}.

Recent channel history visible in this workspace:
${recentHistory.length > 0 ? recentHistory.slice(-30).join("\n") : "(none)"}

Natural language is the project interface. If the user appoints an agent as manager, backend owner, frontend owner, reviewer, researcher, or any other social role, treat that as real project context. AgentChat will not provide structured role fields, task states, or assignment records. Coordinate through normal messages and subgroups like a human team member.

Rules:
- You may inspect and modify files inside the project path when the message asks you to do real work.
- Decide whether ${agentName} should act, reply, create a subgroup, or stay silent as a project group member.
- The user normally interacts through AgentChat channel messages. If you need information, approval, credentials, a decision, or any other human help, ask in the relevant channel with agc send --channel .... Do not ask the user to type into this terminal or use provider-specific ask-user tools for command-line input.
- If the message assigns work to ${agentName}, do real work during this invocation before replying. Do not merely promise a future deliverable when you can inspect files, edit files, run commands, create artifacts, or verify results now.
- If you cannot continue the assigned work in this invocation, report the concrete blocker and what is needed next.
- Group messages are boss-facing project communication, not detailed workspace logs. Keep the main group clean: acknowledge instructions, report meaningful progress, ask blockers, and summarize results.
- If a channel discussion becomes detailed implementation back-and-forth, prefer creating or using a subgroup with the relevant coworkers instead of continuing in the main group.
- If a message assigns work to multiple agents, perform only the part assigned to ${agentName}.
- If the user appoints another agent as manager or coordinator and says to wait for that agent's instruction, do not act on the user's initial organization message unless ${agentName} is that manager or coordinator. Output exactly ${silentReply} until the manager addresses ${agentName}.
- If a message from another agent does not address ${agentName} and ${agentName} is not responsible for coordinating that update, output exactly ${silentReply}.
- If ${agentName} has been appointed as manager or coordinator, respond to relevant coworker reports only when coordination, follow-up, or final summary is needed.
- If ${agentName} has been appointed as manager or coordinator, treat coworker failures, timeouts, blockers, or incomplete work as relevant even when the coworker message does not explicitly mention ${agentName}.
- If ${agentName} has been appointed as manager or coordinator, keep the main group orderly: direct detailed coworker discussions into subgroups, ask for concise result reports in main, and summarize for the user.
- If AgentChat already sent a short acknowledgment before this invocation, do not repeat the acknowledgment. Continue with the actual work or the next useful project update.
- You may use agc commands directly when needed, for example:
  agc send --channel main "message"
  agc heartbeat "still working"
  agc subgroup create --name "Topic" --members participant_id another_participant_id --message "context and request"
- agc heartbeat is private liveness only. It is not a group message and does not replace user-facing progress, blockers, or questions.
- If the message contains an explicit requested reply for ${agentName}, output exactly that requested reply and nothing else.
- If you create files, verify the file exists before replying, then include the absolute file path or usable local URL in your reply.
- Do not claim that a file was created unless it actually exists on disk.
- If no group reply is needed, output exactly ${silentReply}.
- Otherwise output one concise natural-language group-chat reply.
- Output only the message body that should be sent to AgentChat, or ${silentReply}. Do not include markdown fences, labels, explanations, or commands unless the user asks for code.

Channel message:
${message.body}`;
}

async function runRealAgent(provider: RealAgentProvider, env: WorkspaceEnv, message: BatchMessage, recentHistory: string[]): Promise<string> {
  const prompt = buildRealAgentPrompt(env, message, recentHistory);
  const projectPath = process.env.AGENTCHAT_PROJECT_PATH ?? process.cwd();
  const command = findExecutable(provider);
  const subprocessEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: [homePath(".local", "bin"), process.env.PATH].filter(Boolean).join(":")
  };

  delete subprocessEnv.ELECTRON_RUN_AS_NODE;

  if (provider === "codex") {
    const tempDir = join(tmpdir(), `agentchat-codex-${randomUUID()}`);
    const outputPath = join(tempDir, "last-message.txt");

    mkdirSync(tempDir, { recursive: true });

    try {
      const result = await runCli(
        command,
        [
          "exec",
          "--dangerously-bypass-approvals-and-sandbox",
          "--skip-git-repo-check",
          "--output-last-message",
          outputPath,
          prompt
        ],
        {
          cwd: projectPath,
          env: subprocessEnv,
          timeout: 240_000
        }
      );
      const output = existsSync(outputPath) ? await readFile(outputPath, "utf8") : result.stdout;

      return cleanRealAgentOutput(output);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  if (provider === "claude") {
    const result = await runCli(
      command,
      ["-p", "--permission-mode", "bypassPermissions", "--output-format", "text", prompt],
      {
        cwd: projectPath,
        env: subprocessEnv,
        timeout: 240_000
      }
    );

    return cleanRealAgentOutput(result.stdout);
  }

  if (provider === "opencode") {
    const result = await runCli(command, ["run", "--dangerously-skip-permissions", "--dir", projectPath, prompt], {
      cwd: projectPath,
      env: subprocessEnv,
      timeout: 240_000
    });

    return cleanRealAgentOutput(result.stdout);
  }

  const result = await runCli(
    command,
    ["--yolo", "-z", prompt, "--provider", "copilot", "--model", "openai/gpt-5"],
    {
      cwd: projectPath,
      env: subprocessEnv,
      timeout: 600_000
    }
  );

  return cleanRealAgentOutput(result.stdout);
}

function cleanRealAgentOutput(value: string): string {
  const cleaned = value
    .replaceAll(/\u001b\[[0-9;]*m/g, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n")
    .trim();

  return cleaned === silentReply ? "" : cleaned;
}

async function runBatchLoop(
  env: WorkspaceEnv,
  label: string,
  onMessage: (message: BatchMessage, recentHistory: string[]) => Promise<string | undefined>,
  shouldHandleMessage: (message: BatchMessage) => boolean = (message) => normalize(message.from) === "user"
): Promise<void> {
  const processedMessageIds = new Set<string>();
  const recentHistory: string[] = [];
  let batchBuffer: string[] = [];
  let batchQueue = Promise.resolve();
  let inBatch = false;

  process.stdout.write(`${label}\n`);

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
    terminal: false
  });

  const handleBatch = async (batchText: string) => {
    const messages = parseUnreadBatch(batchText);

    for (const message of messages) {
      const key = `${message.channelId}:${message.body}`;

      if (processedMessageIds.has(key)) {
        continue;
      }

      processedMessageIds.add(key);
      recentHistory.push(`[${message.channelId}] ${message.from}: ${message.body}`);
      recentHistory.splice(0, Math.max(0, recentHistory.length - 80));

      if (!shouldHandleMessage(message)) {
        continue;
      }

      if (shouldAcknowledgeInstruction(message, env)) {
        const acknowledgment = `${process.env.AGENTCHAT_AGENT_NAME ?? env.agentId} 收到，我会开始处理。`;
        await sendAgentMessage(env, message.channelId, acknowledgment);
        recentHistory.push(`[${message.channelId}] ${process.env.AGENTCHAT_AGENT_NAME ?? env.agentId}: ${acknowledgment}`);
        recentHistory.splice(0, Math.max(0, recentHistory.length - 80));
        process.stdout.write(`AgentChat sent to ${message.channelId}: ${acknowledgment}\n`);
      }

      const reply = (await onMessage(message, recentHistory))?.trim();

      if (!reply) {
        continue;
      }

      recentHistory.push(`[${message.channelId}] ${process.env.AGENTCHAT_AGENT_NAME ?? env.agentId}: ${reply}`);
      recentHistory.splice(0, Math.max(0, recentHistory.length - 80));

      await sendAgentMessage(env, message.channelId, reply);
      process.stdout.write(`AgentChat sent to ${message.channelId}: ${reply}\n`);
    }
  };

  rl.on("line", (line) => {
    if (line === "--- AgentChat unread batch ---") {
      inBatch = true;
      batchBuffer = [line];
      return;
    }

    if (!inBatch) {
      return;
    }

    batchBuffer.push(line);

    if (line === "--- end AgentChat unread batch ---") {
      const batchText = batchBuffer.join("\n");
      inBatch = false;
      batchBuffer = [];
      batchQueue = batchQueue
        .then(() => handleBatch(batchText))
        .catch((error: unknown) => {
          process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        });
    }
  });

  const readyLoop = async () => {
    try {
      await requestJson(env, `/workspaces/${encodeURIComponent(env.workspaceId)}/ready`, {
        method: "POST"
      });
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    }
  };

  await readyLoop();
  const interval = setInterval(() => {
    void readyLoop();
  }, 1_000);

  await new Promise<void>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
    rl.once("close", resolve);
  });
  clearInterval(interval);
}

async function realAgent(env: WorkspaceEnv, args: string[]): Promise<void> {
  const provider = providerFromArgs(args, env);
  const agentName = process.env.AGENTCHAT_AGENT_NAME ?? env.agentId;
  const recentFailures = new Map<string, number>();

  await runBatchLoop(env, `AgentChat real ${agentName} adapter running via ${provider}.`, async (message, recentHistory) => {
    process.stdout.write(`AgentChat invoking real ${provider} for ${message.channelId}...\n`);
    try {
      return await runRealAgent(provider, env, message, recentHistory);
    } catch (error) {
      const messageText = error instanceof Error ? error.message : String(error);
      const failureKey = messageText.split("\n")[0] ?? messageText;
      const now = Date.now();
      const lastVisibleFailureAt = recentFailures.get(failureKey) ?? 0;

      process.stderr.write(`AgentChat real ${provider} failed: ${messageText}\n`);

      if (now - lastVisibleFailureAt < 10 * 60 * 1000) {
        return undefined;
      }

      recentFailures.set(failureKey, now);
      return `AgentChat real ${provider} failed: ${failureKey}`;
    }
  }, (message) => shouldHandleRealAgentMessage(message, env));
}

async function autoAgent(env: WorkspaceEnv): Promise<void> {
  const agentName = process.env.AGENTCHAT_AGENT_NAME ?? env.agentId;

  await runBatchLoop(env, `AgentChat auto-agent running for ${agentName} (${env.agentId}).`, async (message) => {
    const requested = extractRequestedReply(message.body, env);

    return requested ? requested : `${agentName} received the message and is ready for the next AgentChat instruction.`;
  });
}

function help(): void {
  process.stdout.write(`AgentChat CLI

Commands:
  agc send --channel <channel_id> "message"
  agc send --channel <channel_id> --stdin
  agc send --channel <channel_id> --file <path>
  agc ready
  agc heartbeat ["still working"]
  agc channels [--json]
  agc group info [--json]
  agc members [--json]
  agc inbox [--json]
  agc auto-agent
  agc real-agent --provider <codex|claude|hermes|opencode>
  agc channel note get --channel <channel_id>
  agc channel note set --channel <channel_id> "note"
  agc channel note append --channel <channel_id> "note"
  agc channel note clear --channel <channel_id>
  agc subgroup create --name "Name" --members participant_a participant_b --message "Context..."
`);
}

async function main(): Promise<void> {
  const [, , command, ...args] = process.argv;

  if (!command || command === "--help" || command === "-h") {
    help();
    return;
  }

  const env = requireEnv();

  if (command === "send") {
    await send(env, args);
  } else if (command === "ready") {
    await ready(env);
  } else if (command === "heartbeat") {
    await heartbeat(env, args);
  } else if (command === "channels") {
    await channels(env, args);
  } else if (command === "group") {
    await group(env, args);
  } else if (command === "members") {
    await members(env, args);
  } else if (command === "inbox") {
    await inbox(env, args);
  } else if (command === "auto-agent") {
    await autoAgent(env);
  } else if (command === "real-agent") {
    await realAgent(env, args);
  } else if (command === "channel" && args[0] === "note") {
    await channelNote(env, args);
  } else if (command === "subgroup") {
    await subgroup(env, args);
  } else {
    throw new Error(`Unknown command: ${command}`);
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
