import type { AgentChatSnapshot, CreateGroupInput, CreateMessageInput } from "../../../shared/types";

async function readJson<T>(response: Response): Promise<T> {
  if (!response.ok) {
    throw new Error(`AgentChat API request failed: ${response.status}`);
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
