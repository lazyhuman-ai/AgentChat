import { AlertTriangle, Check, Clock, SkipForward } from "lucide-react";

import type { DeliveryReceiptView } from "../../../shared/types";

type ReceiptState = DeliveryReceiptView["state"];

const deliveryLabels: Record<ReceiptState, string> = {
  read: "Read",
  unread: "Unread",
  failed: "Failed",
  skipped: "Skipped"
};

const deliveryIcons: Record<ReceiptState, typeof Check> = {
  read: Check,
  unread: Clock,
  failed: AlertTriangle,
  skipped: SkipForward
};

interface DeliveryDetailProps {
  onRetryReceipt: (receiptId: string) => void;
  onSkipReceipt: (receiptId: string) => void;
  receipts: DeliveryReceiptView[];
}

export function DeliveryDetail({ onRetryReceipt, onSkipReceipt, receipts }: DeliveryDetailProps) {
  const grouped = {
    read: receipts.filter((receipt) => receipt.state === "read"),
    unread: receipts.filter((receipt) => receipt.state === "unread"),
    failed: receipts.filter((receipt) => receipt.state === "failed"),
    skipped: receipts.filter((receipt) => receipt.state === "skipped")
  };

  return (
    <div className="delivery-popover">
      <div className="delivery-popover-title">Message delivery</div>
      {(Object.keys(grouped) as ReceiptState[]).map((state) => {
        const Icon = deliveryIcons[state];
        const rows = grouped[state];

        if (rows.length === 0) {
          return null;
        }

        return (
          <section className={`delivery-section ${state}`} key={state}>
            <h3>
              <Icon size={14} />
              {deliveryLabels[state]}
              <span>{rows.length}</span>
            </h3>
            {rows.map((receipt) => (
              <div className="delivery-row" key={receipt.id}>
                <div>
                  <strong>{receipt.agentName}</strong>
                  <span>{receipt.detail}</span>
                </div>
                <div className="delivery-actions">
                  {receipt.deliveredAt ? <time>{receipt.deliveredAt}</time> : null}
                  {state === "failed" ? (
                    <button onClick={() => onRetryReceipt(receipt.id)} type="button">
                      Retry
                    </button>
                  ) : null}
                  {state === "failed" || state === "unread" ? (
                    <>
                      <button className="danger-button" onClick={() => onSkipReceipt(receipt.id)} type="button">
                        Skip
                      </button>
                    </>
                  ) : null}
                </div>
              </div>
            ))}
          </section>
        );
      })}
    </div>
  );
}
