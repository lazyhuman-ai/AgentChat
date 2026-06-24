import { isValidElement, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import type { DeliveryReceiptView } from "../../../shared/types";
import { DeliveryDetail } from "./DeliveryDetail";

interface ElementRecord {
  className?: string;
  onClick?: () => void;
  text: string;
  type: string;
}

function textFrom(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") {
    return "";
  }

  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }

  if (Array.isArray(node)) {
    return node.map(textFrom).join("");
  }

  if (isValidElement<{ children?: ReactNode }>(node)) {
    return textFrom(node.props.children);
  }

  return "";
}

function collectElements(node: ReactNode): ElementRecord[] {
  if (node === null || node === undefined || typeof node === "boolean" || typeof node === "string" || typeof node === "number") {
    return [];
  }

  if (Array.isArray(node)) {
    return node.flatMap(collectElements);
  }

  if (!isValidElement<{ children?: ReactNode; className?: string; onClick?: () => void }>(node)) {
    return [];
  }

  const type = typeof node.type === "string" ? node.type : "component";

  return [
    {
      className: node.props.className,
      onClick: node.props.onClick,
      text: textFrom(node.props.children),
      type
    },
    ...collectElements(node.props.children)
  ];
}

function receipt(input: Partial<DeliveryReceiptView> & Pick<DeliveryReceiptView, "id" | "agentId" | "agentName" | "state">): DeliveryReceiptView {
  return {
    detail: "queued for delivery",
    participantId: input.agentId,
    workspace: `terminal-${input.agentId}`,
    ...input
  };
}

describe("DeliveryDetail", () => {
  it("shows per-message failed and skipped receipts with receipt-scoped actions", () => {
    const onRetryReceipt = vi.fn();
    const onSkipReceipt = vi.fn();
    const view = DeliveryDetail({
      onRetryReceipt,
      onSkipReceipt,
      receipts: [
          receipt({
            agentId: "codex",
            agentName: "Codex",
            deliveredAt: "15:31",
            detail: "delivered through terminal stdin",
            id: "receipt-read",
            state: "read"
          }),
          receipt({
            agentId: "claude",
            agentName: "Claude Code",
            detail: "stdin write failed",
            id: "receipt-failed",
            state: "failed"
          }),
          receipt({
            agentId: "opencode",
            agentName: "OpenCode",
            detail: "Attention required: no workspace activity",
            id: "receipt-unread-attention",
            state: "unread"
          }),
          receipt({
            agentId: "hermes",
            agentName: "Hermes",
            detail: "skipped by user; history has a gap",
            id: "receipt-skipped",
            state: "skipped"
          })
        ]
    });
    const elements = collectElements(view);
    const popover = elements.find((element) => element.className === "delivery-popover");
    const failedSection = elements.find((element) => element.className === "delivery-section failed");
    const unreadSection = elements.find((element) => element.className === "delivery-section unread");
    const skippedSection = elements.find((element) => element.className === "delivery-section skipped");
    const retryButton = elements.find((element) => element.type === "button" && element.text === "Retry");
    const skipButtons = elements.filter((element) => element.type === "button" && element.text === "Skip");

    expect(popover?.text).toContain("Message delivery");
    expect(failedSection?.text).toContain("Failed");
    expect(failedSection?.text).toContain("Claude Code");
    expect(failedSection?.text).toContain("stdin write failed");
    expect(unreadSection?.text).toContain("OpenCode");
    expect(unreadSection?.text).toContain("Attention required");
    expect(skipButtons).toHaveLength(2);
    expect(skippedSection?.text).toContain("Skipped");
    expect(skippedSection?.text).toContain("Hermes");
    expect(skippedSection?.text).toContain("history has a gap");

    retryButton?.onClick?.();
    skipButtons[0]?.onClick?.();
    skipButtons[1]?.onClick?.();

    expect(onRetryReceipt).toHaveBeenCalledWith("receipt-failed");
    expect(onSkipReceipt).toHaveBeenCalledWith("receipt-failed");
    expect(onSkipReceipt).toHaveBeenCalledWith("receipt-unread-attention");
  });
});
