#!/usr/bin/env node

import { readFile } from "node:fs/promises";

interface WorkspaceEnv {
  agentId: string;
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
  const groupId = process.env.AGENTCHAT_GROUP_ID;

  if (!apiUrl || !authToken || !workspaceId || !agentId || !groupId) {
    throw new Error(
      "AgentChat environment is missing. Open this command inside an AgentChat workspace terminal."
    );
  }

  return {
    agentId,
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
  const response = await fetch(new URL(path, env.apiUrl), {
    ...init,
    headers: {
      authorization: `Bearer ${env.authToken}`,
      "content-type": "application/json",
      "x-agentchat-agent-id": env.agentId,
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
  const channelId = readOption(args, "--channel");

  if (!channelId) {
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

  await requestJson(env, "/agent/messages", {
    method: "POST",
    body: JSON.stringify({
      channelId,
      body
    })
  });

  process.stdout.write(`Sent to ${channelId}\n`);
}

async function ready(env: WorkspaceEnv): Promise<void> {
  await requestJson(env, `/workspaces/${encodeURIComponent(env.workspaceId)}/ready`, {
    method: "POST"
  });
  process.stdout.write("AgentChat ready acknowledged. Unread messages were delivered if any were queued.\n");
}

async function channels(env: WorkspaceEnv, args: string[]): Promise<void> {
  const result = await requestJson(env, `/groups/${encodeURIComponent(env.groupId)}/channels`);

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

    const value = args[index + 1];

    if (value) {
      values.push(value);
    }

    index += 1;
  }

  return values;
}

async function subgroup(env: WorkspaceEnv, args: string[]): Promise<void> {
  const subcommand = args[0];

  if (subcommand !== "create") {
    throw new Error('Usage: agc subgroup create --name "Name" --members claude,hermes --message "Context..."');
  }

  const name = readOption(args, "--name");
  const message = readOption(args, "--message");
  const memberValues = readRepeatedOption(args, "--members");
  const memberAgentIds = memberValues.flatMap((value) =>
    value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean)
  );

  if (!name?.trim()) {
    throw new Error("AgentChat error: --name is required for subgroup creation.");
  }

  if (memberAgentIds.length === 0) {
    throw new Error("AgentChat error: --members is required for subgroup creation.");
  }

  if (!message?.trim()) {
    throw new Error("AgentChat error: --message is required. It is the first message other subgroup members receive.");
  }

  const result = await requestJson(env, "/subgroups", {
    method: "POST",
    body: JSON.stringify({
      name,
      memberAgentIds,
      message
    })
  });

  const snapshot = result as { channels?: Array<{ id: string; name: string }> };
  const channel = snapshot.channels?.find((candidate) => candidate.name === name);

  process.stdout.write(`Created subgroup ${channel?.id ?? name}\n`);
}

function help(): void {
  process.stdout.write(`AgentChat CLI

Commands:
  agc send --channel <channel_id> "message"
  agc send --channel <channel_id> --stdin
  agc send --channel <channel_id> --file <path>
  agc ready
  agc channels [--json]
  agc group info [--json]
  agc members [--json]
  agc inbox [--json]
  agc channel note get --channel <channel_id>
  agc channel note set --channel <channel_id> "note"
  agc channel note append --channel <channel_id> "note"
  agc channel note clear --channel <channel_id>
  agc subgroup create --name "Name" --members claude,hermes --message "Context..."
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
  } else if (command === "channels") {
    await channels(env, args);
  } else if (command === "group") {
    await group(env, args);
  } else if (command === "members") {
    await members(env, args);
  } else if (command === "inbox") {
    await inbox(env, args);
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
