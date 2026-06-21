import { describe, expect, it, vi } from "vitest";
import { IMESSAGE_DIRECT_MESSAGE_SUBJECTS } from "./cil-message-ingress-monitor.ts";
import {
  createMainOperatorNotificationOutboundPayload,
  validateImessageDirectOutboundPayload,
} from "./imessage-direct-outbound.ts";
import {
  isMainSessionOperatorNotificationText,
  publishMainSessionOperatorNotification,
} from "./imessage-operator-notification.ts";

describe("main-session iMessage operator notifications", () => {
  it("allows only selected main-session system event prefixes", () => {
    expect(isMainSessionOperatorNotificationText("[OC-READY] done")).toBe(true);
    expect(isMainSessionOperatorNotificationText("[OC-USAGE-WARN] low")).toBe(true);
    expect(isMainSessionOperatorNotificationText("[EMAIL-SEARCH-RESULT] count=1")).toBe(true);
    expect(isMainSessionOperatorNotificationText("[EMAIL-SEARCH-ERROR] failed")).toBe(true);
    expect(isMainSessionOperatorNotificationText("plain dashboard event")).toBe(false);
  });

  it("publishes allowlisted outbound payloads only when enabled", async () => {
    const publishOutbound = vi.fn(async () => {});
    const sentOutbound = new Set<string>();

    await expect(
      publishMainSessionOperatorNotification({
        text: "[OC-READY] cooldown expired",
        correlationId: "job-1",
        env: {},
        publishOutbound,
        sentOutbound,
      }),
    ).resolves.toBe("disabled");
    expect(publishOutbound).not.toHaveBeenCalled();

    await expect(
      publishMainSessionOperatorNotification({
        text: "[OC-READY] cooldown expired",
        correlationId: "job-1",
        env: { CIL_IMESSAGE_OUTBOUND_ENABLED: "true" },
        publishOutbound,
        sentOutbound,
      }),
    ).resolves.toBe("published");
    await expect(
      publishMainSessionOperatorNotification({
        text: "[OC-READY] cooldown expired",
        correlationId: "job-1",
        env: { CIL_IMESSAGE_OUTBOUND_ENABLED: "true" },
        publishOutbound,
        sentOutbound,
      }),
    ).resolves.toBe("deduped");

    expect(publishOutbound).toHaveBeenCalledTimes(1);
    expect(publishOutbound).toHaveBeenCalledWith(
      IMESSAGE_DIRECT_MESSAGE_SUBJECTS.send,
      expect.objectContaining({
        recipient: "+16315228615",
        reason: "operator-notification",
        sourceSession: "agent:main:main",
        text: "[OC-READY] cooldown expired",
      }),
    );
  });

  it("keeps non-allowlisted main-session replies dashboard-only", async () => {
    const publishOutbound = vi.fn(async () => {});

    await expect(
      publishMainSessionOperatorNotification({
        text: "Status: gateway healthy",
        correlationId: "dashboard-status",
        env: { CIL_IMESSAGE_OUTBOUND_ENABLED: "true" },
        publishOutbound,
        sentOutbound: new Set(),
      }),
    ).resolves.toBe("not-eligible");
    expect(publishOutbound).not.toHaveBeenCalled();
  });

  it("rejects wrong source sessions", () => {
    const payload = createMainOperatorNotificationOutboundPayload({
      text: "[EMAIL-SEARCH-RESULT] count=1",
      correlationId: "email-1",
    });
    expect(payload).not.toBeNull();
    expect(
      validateImessageDirectOutboundPayload({
        ...payload!,
        sourceSession: "agent:other:main",
      }),
    ).toEqual({ ok: false, reason: "source-session-not-allowed" });
  });
});
