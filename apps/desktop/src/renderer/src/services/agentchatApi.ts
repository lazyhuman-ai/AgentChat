import type {
  AddAgentParticipantInput,
  AgentChatSnapshot,
  AgentDirectoryItem,
  CreateAgentDirectoryInput,
  CreateGroupInput,
  CreateMessageInput
} from "../../../shared/types";

async function readJson<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const body = await response.json().catch(() => undefined) as { error?: string } | undefined;

    throw new Error(body?.error ?? `AgentChat API request failed: ${response.status}`);
  }

  return (await response.json()) as T;
}

export async function getSnapshot(baseUrl: string, groupId?: string): Promise<AgentChatSnapshot> {
  const url = new URL(`${baseUrl}/snapshot`);

  if (groupId) {
    url.searchParams.set("groupId", groupId);
  }

  return readJson<AgentChatSnapshot>(await fetch(url));
}

export async function createGroup(baseUrl: string, input: CreateGroupInput): Promise<AgentChatSnapshot> {
  return readJson<AgentChatSnapshot>(
    await fetch(`${baseUrl}/groups`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify(input)
    })
  );
}

export async function deleteProjectGroup(baseUrl: string, groupId: string): Promise<AgentChatSnapshot> {
  return readJson<AgentChatSnapshot>(
    await fetch(`${baseUrl}/groups/${encodeURIComponent(groupId)}`, {
      method: "DELETE"
    })
  );
}

export async function deleteChannel(baseUrl: string, groupId: string, channelId: string): Promise<AgentChatSnapshot> {
  return readJson<AgentChatSnapshot>(
    await fetch(`${baseUrl}/groups/${encodeURIComponent(groupId)}/channels/${encodeURIComponent(channelId)}`, {
      method: "DELETE"
    })
  );
}

export async function addChannelMember(
  baseUrl: string,
  groupId: string,
  channelId: string,
  participantId: string
): Promise<AgentChatSnapshot> {
  return readJson<AgentChatSnapshot>(
    await fetch(
      `${baseUrl}/groups/${encodeURIComponent(groupId)}/channels/${encodeURIComponent(channelId)}/members/${encodeURIComponent(participantId)}`,
      {
        method: "POST"
      }
    )
  );
}

export async function removeChannelMember(
  baseUrl: string,
  groupId: string,
  channelId: string,
  participantId: string
): Promise<AgentChatSnapshot> {
  return readJson<AgentChatSnapshot>(
    await fetch(
      `${baseUrl}/groups/${encodeURIComponent(groupId)}/channels/${encodeURIComponent(channelId)}/members/${encodeURIComponent(participantId)}`,
      {
        method: "DELETE"
      }
    )
  );
}

export async function createMessage(baseUrl: string, input: CreateMessageInput): Promise<AgentChatSnapshot> {
  return readJson<AgentChatSnapshot>(
    await fetch(`${baseUrl}/messages`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify(input)
    })
  );
}

export async function getAgentDirectory(baseUrl: string): Promise<AgentDirectoryItem[]> {
  return readJson<AgentDirectoryItem[]>(await fetch(`${baseUrl}/agents`));
}

export async function createAgentDirectoryItem(
  baseUrl: string,
  input: CreateAgentDirectoryInput
): Promise<AgentDirectoryItem[]> {
  return readJson<AgentDirectoryItem[]>(
    await fetch(`${baseUrl}/agents`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify(input)
    })
  );
}

export async function probeAgent(
  baseUrl: string,
  input: { provider: string; command?: string; args?: string[]; mode?: string }
): Promise<{
  ok: boolean;
  provider: string;
  command: string;
  args: string[];
  version: string;
  adapter?: {
    launch?: {
      command?: string;
      args: string[];
      onboardingDelivery?: string;
      summary?: string;
    };
    resume?: {
      args: string[];
      summary?: string;
    };
  };
  preflight?: { ok: boolean; reason?: string; action?: string; logs: string[] };
  resume: { ok: boolean; reason?: string; action?: string };
  logs: string[];
}> {
  return readJson(
    await fetch(`${baseUrl}/agents/probe`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify(input)
    })
  );
}

export async function addAgentParticipant(
  baseUrl: string,
  input: AddAgentParticipantInput
): Promise<AgentChatSnapshot> {
  return readJson<AgentChatSnapshot>(
    await fetch(`${baseUrl}/groups/${encodeURIComponent(input.groupId)}/participants`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        agentId: input.agentId,
        alias: input.alias
      })
    })
  );
}

export async function removeAgentParticipant(baseUrl: string, groupId: string, participantId: string): Promise<AgentChatSnapshot> {
  return readJson<AgentChatSnapshot>(
    await fetch(`${baseUrl}/groups/${encodeURIComponent(groupId)}/participants/${encodeURIComponent(participantId)}`, {
      method: "DELETE"
    })
  );
}

export async function skipDeliveryReceipt(baseUrl: string, receiptId: string): Promise<AgentChatSnapshot> {
  return readJson<AgentChatSnapshot>(
    await fetch(`${baseUrl}/delivery-receipts/${receiptId}/skip`, {
      method: "POST"
    })
  );
}

export async function retryDeliveryReceipt(baseUrl: string, receiptId: string): Promise<AgentChatSnapshot> {
  return readJson<AgentChatSnapshot>(
    await fetch(`${baseUrl}/delivery-receipts/${receiptId}/retry`, {
      method: "POST"
    })
  );
}
