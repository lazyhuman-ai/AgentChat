import { Send } from "lucide-react";
import { useMemo, useState } from "react";

import type { MessageView, DeliveryReceiptView } from "../../../shared/types";
import { Avatar } from "./Avatar";
import { DeliveryDetail } from "./DeliveryDetail";

function countByState(message: MessageView, state: DeliveryReceiptView["state"]): number {
  return message.receipts.filter((receipt) => receipt.state === state).length;
}

interface MessageListProps {
  activeGroupId: string;
  selectedChannelId: string;
  selectedChannelName: string;
  messages: MessageView[];
  onRetryReceipt: (receiptId: string) => Promise<void>;
  onSendMessage: (body: string) => Promise<void>;
  onSkipReceipt: (receiptId: string) => Promise<void>;
}

export function MessageList({
  activeGroupId: _activeGroupId,
  selectedChannelId: _selectedChannelId,
  selectedChannelName,
  messages,
  onRetryReceipt,
  onSkipReceipt,
  onSendMessage
}: MessageListProps) {
  const [draft, setDraft] = useState("");
  const visibleMessages = useMemo(() => messages, [messages]);

  const submitMessage = async () => {
    const body = draft.trim();

    if (!body) {
      return;
    }

    setDraft("");
    await onSendMessage(body);
  };

  return (
    <main className="message-pane">
      <header className="channel-header">
        <div>
          <h1># {selectedChannelName}</h1>
          <p>Boss-facing project group for AgentChat V1 development.</p>
        </div>
        <button className="header-button" type="button">
          Delivery health
        </button>
      </header>

      <section className="message-list" aria-label="Messages">
        <div className="date-divider">
          <span>Today</span>
        </div>
        {visibleMessages.map((message, index) => (
          <article className="message-row" key={message.id}>
            <Avatar color={message.authorColor} label={message.authorInitials} />
            <div className="message-content">
              <div className="message-meta">
                <strong>{message.author}</strong>
                {message.source ? <span>{message.source}</span> : null}
                <time>{message.time}</time>
              </div>
              <p>{message.body}</p>
              <div className="delivery-summary">
                <button type="button">
                  {countByState(message, "read")} read · {countByState(message, "unread")} unread ·{" "}
                  {countByState(message, "failed")} failed · {countByState(message, "skipped")} skipped
                </button>
                {index === 0 ? (
                  <DeliveryDetail
                    onRetryReceipt={(receiptId) => void onRetryReceipt(receiptId)}
                    onSkipReceipt={(receiptId) => void onSkipReceipt(receiptId)}
                    receipts={message.receipts}
                  />
                ) : null}
              </div>
            </div>
          </article>
        ))}
      </section>

      <footer className="composer">
        <textarea
          aria-label="Message composer"
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              void submitMessage();
            }
          }}
          placeholder={`Message #${selectedChannelName}`}
          rows={2}
          value={draft}
        />
        <button aria-label="Send message" onClick={() => void submitMessage()} type="button">
          <Send size={18} />
        </button>
      </footer>
    </main>
  );
}
