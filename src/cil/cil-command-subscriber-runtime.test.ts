import { describe, expect, it, vi } from "vitest";
import type { AiOperationsHandleResult } from "./ai-operations-control-plane.ts";
import {
  createImessageDirectMessageContext,
  dispatchImessageDirectMessage,
  formatCilOperatorVisibleEvent,
  formatImessageDirectVisibleEvent,
  handleImessageDirectOutboundReply,
  handleEmailSearchResult,
} from "./cil-command-subscriber-runtime.ts";
import { IMESSAGE_DIRECT_MESSAGE_SUBJECTS } from "./cil-message-ingress-monitor.ts";

describe("CIL command subscriber runtime visibility", () => {
  it("formats CIL_PING as an operator-visible CIL-PONG without message body", () => {
    const visible = formatCilOperatorVisibleEvent(
      {
        type: "CIL_PING",
        source: "host-imessage-bridge",
        messageId: "44390",
        bodyHash: "hash",
        body: "[CIL-PING]",
      },
      { publications: [], dashboard: emptyDashboard() },
    );

    expect(visible?.text).toBe("[CIL-PONG] received from host-imessage-bridge messageId=44390");
    expect(visible?.text).not.toContain("[CIL-PING]");
  });

  it("formats CIL_INCIDENT with classification and operator choices", () => {
    const visible = formatCilOperatorVisibleEvent(
      {
        type: "CIL_INCIDENT",
        source: "host-imessage-bridge",
        messageId: "44391",
        correlationId: "demo-010",
        worker: "codex-ide-01",
        reason: "CODEX_USAGE_RESET_AVAILABLE",
        task: "Email Search",
        bodyHash: "hash",
        body: "do not log me",
      },
      {
        publications: [
          {
            subject: "oc.notice.human",
            payload: {
              correlationId: "demo-010",
              operatorClassification: "WORKER_CAPACITY_EXHAUSTED",
              choices: ["use-reset", "reduce", "reroute", "cancel"],
            },
          },
        ],
        dashboard: emptyDashboard(),
      },
    );

    expect(visible?.text).toContain("[CIL-INCIDENT]");
    expect(visible?.text).toContain("classification=WORKER_CAPACITY_EXHAUSTED");
    expect(visible?.text).toContain("choices=RESET REDUCE REROUTE CANCEL");
    expect(visible?.text).not.toContain("do not log me");
  });

  it("does not create a visible event for malformed unknown commands", () => {
    expect(
      formatCilOperatorVisibleEvent(
        { type: "CIL_UNKNOWN", source: "host-imessage-bridge", messageId: "1" },
        { publications: [], dashboard: emptyDashboard() },
      ),
    ).toBeNull();
  });
});

describe("CIL command subscriber direct iMessage visibility", () => {
  it("formats allowed direct iMessage events for the restored direct session", () => {
    const visible = formatImessageDirectVisibleEvent({
      type: "IMESSAGE_DIRECT_MESSAGE",
      source: "host-imessage-bridge",
      sender: "+16315228615",
      channel: "imessage",
      sessionKey: "agent:main:imessage:default:direct:+16315228615",
      messageId: "44401",
      bodyHash: "hash",
      body: "Hello OC",
    });

    expect(visible).toEqual({
      sessionKey: "agent:main:imessage:default:direct:+16315228615",
      contextKey: "imessage:direct:44401:hash",
      messageId: "44401",
      sender: "+16315228615",
      body: "Hello OC",
    });
  });

  it("rejects other senders and wildcard session targets", () => {
    expect(
      formatImessageDirectVisibleEvent({
        type: "IMESSAGE_DIRECT_MESSAGE",
        sender: "+15551234567",
        channel: "imessage",
        sessionKey: "agent:main:imessage:default:direct:+15551234567",
        messageId: "44401",
        bodyHash: "hash",
        body: "Hello OC",
      }),
    ).toBeNull();
    expect(
      formatImessageDirectVisibleEvent({
        type: "IMESSAGE_DIRECT_MESSAGE",
        sender: "+16315228615",
        channel: "imessage",
        sessionKey: "agent:main:imessage:default:direct:*",
        messageId: "44401",
        bodyHash: "hash",
        body: "Hello OC",
      }),
    ).toBeNull();
  });

  it("creates a direct-session inbound context for normal iMessage dispatch", () => {
    const event = formatImessageDirectVisibleEvent({
      type: "IMESSAGE_DIRECT_MESSAGE",
      sender: "+16315228615",
      channel: "imessage",
      sessionKey: "agent:main:imessage:default:direct:+16315228615",
      messageId: "44405",
      bodyHash: "hash",
      body: "Hello OC",
      timestamp: "2026-06-20T19:02:21.000Z",
    });

    expect(event).not.toBeNull();
    const ctx = createImessageDirectMessageContext(event!);

    expect(ctx).toMatchObject({
      Body: "Hello OC",
      CommandBody: "Hello OC",
      SessionKey: "agent:main:imessage:default:direct:+16315228615",
      Provider: "imessage",
      Surface: "imessage",
      OriginatingChannel: "imessage",
      OriginatingTo: "+16315228615",
      ExplicitDeliverRoute: true,
      AccountId: "default",
      ChatType: "direct",
      MessageSid: "44405",
      SenderE164: "+16315228615",
      RuntimePolicySessionKey: "agent:main:imessage:default:direct:+16315228615",
    });
  });

  it("dispatches normal iMessage events without requiring outbound transport", async () => {
    const event = formatImessageDirectVisibleEvent({
      type: "IMESSAGE_DIRECT_MESSAGE",
      sender: "+16315228615",
      channel: "imessage",
      sessionKey: "agent:main:imessage:default:direct:+16315228615",
      messageId: "44405",
      bodyHash: "hash",
      body: "Hello OC",
    });
    const dispatch = vi.fn(
      async (params: { replyOptions?: { onAgentRunStart?: (id: string) => void } }) => {
        params.replyOptions?.onAgentRunStart?.("run-1");
        return { queuedFinal: true, counts: { tool: 0, block: 0, final: 1 } };
      },
    );
    const log = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };

    const result = await dispatchImessageDirectMessage({
      cfg: {},
      log,
      event: event!,
      dispatch: dispatch as never,
    });

    expect(result).toEqual({ ok: true, agentRunStarted: true, outbound: "disabled" });
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch.mock.calls[0]?.[0].ctx).toMatchObject({
      Body: "Hello OC",
      SessionKey: "agent:main:imessage:default:direct:+16315228615",
    });
    expect(
      log.info.mock.calls.some((call) => String(call[0]).includes("agent run requested")),
    ).toBe(true);
  });

  it("publishes final assistant replies to the allowlisted outbound subject when enabled", async () => {
    const event = formatImessageDirectVisibleEvent({
      type: "IMESSAGE_DIRECT_MESSAGE",
      sender: "+16315228615",
      channel: "imessage",
      sessionKey: "agent:main:imessage:default:direct:+16315228615",
      messageId: "44405",
      bodyHash: "hash",
      body: "Hello OC",
    });
    const published: unknown[] = [];
    const log = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };

    const result = await handleImessageDirectOutboundReply({
      env: { CIL_IMESSAGE_OUTBOUND_ENABLED: "true" },
      event: event!,
      info: { kind: "final" },
      log,
      payload: { text: "Hi from OC" },
      publishOutbound: async (payload) => {
        published.push(payload);
      },
      sentOutbound: new Set(),
    });

    expect(result).toBe("published");
    expect(published).toEqual([
      expect.objectContaining({
        type: "IMESSAGE_DIRECT_MESSAGE_SEND",
        source: "openclaw-gateway",
        session: "agent:main:imessage:default:direct:+16315228615",
        recipient: "+16315228615",
        text: "Hi from OC",
        replyToMessageId: "44405",
      }),
    ]);
    expect(
      log.info.mock.calls.some((call) =>
        String(call[0]).includes(IMESSAGE_DIRECT_MESSAGE_SUBJECTS.send),
      ),
    ).toBe(true);
  });

  it("publishes /status replies only when they originated from the direct iMessage session", async () => {
    const event = formatImessageDirectVisibleEvent({
      type: "IMESSAGE_DIRECT_MESSAGE",
      sender: "+16315228615",
      channel: "imessage",
      sessionKey: "agent:main:imessage:default:direct:+16315228615",
      messageId: "status-001",
      bodyHash: "hash",
      body: "/status",
    });
    const published: unknown[] = [];
    const log = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };

    const result = await handleImessageDirectOutboundReply({
      env: { CIL_IMESSAGE_OUTBOUND_ENABLED: "true" },
      event: event!,
      info: { kind: "final" },
      log,
      payload: { text: "Status: gateway healthy" },
      publishOutbound: async (payload) => {
        published.push(payload);
      },
      sentOutbound: new Set(),
    });

    expect(result).toBe("published");
    expect(published).toEqual([
      expect.objectContaining({
        recipient: "+16315228615",
        replyToMessageId: "status-001",
        session: "agent:main:imessage:default:direct:+16315228615",
        text: "Status: gateway healthy",
      }),
    ]);
  });

  it("does not publish duplicate or non-final direct iMessage replies", async () => {
    const event = formatImessageDirectVisibleEvent({
      type: "IMESSAGE_DIRECT_MESSAGE",
      sender: "+16315228615",
      channel: "imessage",
      sessionKey: "agent:main:imessage:default:direct:+16315228615",
      messageId: "44405",
      bodyHash: "hash",
      body: "Hello OC",
    });
    const published: unknown[] = [];
    const sentOutbound = new Set<string>();
    const log = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const base = {
      env: { CIL_IMESSAGE_OUTBOUND_ENABLED: "true" },
      event: event!,
      log,
      payload: { text: "Hi from OC" },
      publishOutbound: async (payload: never) => {
        published.push(payload);
      },
      sentOutbound,
    };

    await handleImessageDirectOutboundReply({ ...base, info: { kind: "final" } });
    await handleImessageDirectOutboundReply({ ...base, info: { kind: "final" } });
    const blockResult = await handleImessageDirectOutboundReply({
      ...base,
      info: { kind: "block" },
      payload: { text: "partial" },
    });

    expect(published).toHaveLength(1);
    expect(blockResult).toBe("skipped");
  });
});

describe("CIL command subscriber email.search visibility", () => {
  it("creates an OC-visible main-session event for email.search results", async () => {
    const log = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };

    const queued = await handleEmailSearchResult({
      cfg: {},
      env: {},
      log,
      subject: "cil.task.result.email.search",
      payload: {
        correlationId: "gmail-smoke-001",
        status: "ok",
        count: 0,
        messages: [],
        sideEffects: "none",
      },
    });

    expect(queued).toBe(true);
    expect(
      log.info.mock.calls.some((call) =>
        String(call[0]).includes("OC-visible email.search event created"),
      ),
    ).toBe(true);
  });

  it("rejects malformed email.search results", async () => {
    const log = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };

    const queued = await handleEmailSearchResult({
      cfg: {},
      log,
      subject: "cil.task.result.email.search",
      payload: { status: "ok" },
    });

    expect(queued).toBe(false);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("rejected email.search result"));
  });

  it("publishes email.search main-session iMessage notifications when enabled", async () => {
    const log = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const publishOutbound = vi.fn(async () => {});

    await handleEmailSearchResult({
      cfg: {},
      env: { CIL_IMESSAGE_OUTBOUND_ENABLED: "true" },
      log,
      publishOutbound,
      subject: "cil.task.result.email.search",
      payload: {
        correlationId: "gmail-smoke-002",
        status: "ok",
        count: 1,
        messages: [{ subject: "Safe subject" }],
        sideEffects: "none",
      },
    });

    expect(publishOutbound).toHaveBeenCalledWith(
      "imessage.direct.message.send",
      expect.objectContaining({
        recipient: "+16315228615",
        reason: "operator-notification",
        sourceSession: "agent:main:main",
        text: expect.stringContaining("[EMAIL-SEARCH-RESULT]"),
      }),
    );
  });
});

function emptyDashboard(): AiOperationsHandleResult["dashboard"] {
  return {
    generatedAt: "2026-06-20T00:00:00.000Z",
    incidentsBySeverity: { P1: 0, P2: 0, P3: 0, P4: 0 },
    openIncidents: [],
    workerSummary: { online: 0, degraded: 0, recovering: 0, offline: 0, suspended: 0 },
  };
}
