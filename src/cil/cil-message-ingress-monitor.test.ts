import { describe, expect, it } from "vitest";
import {
  CIL_GATEWAY_COMMAND_SUBJECTS,
  CIL_MESSAGE_INGRESS_DEFAULTS,
  CilMessageIngressMonitor,
  IMESSAGE_DIRECT_MESSAGE_SUBJECTS,
  IMESSAGE_DIRECT_SESSION_KEY,
  createCilIngressDedupeKey,
  formatCilCommandResponse,
  hashNormalizedBody,
  parseCilCommand,
  type CilIngressMessage,
  type CilMonitorPublication,
} from "./cil-message-ingress-monitor.ts";

const now = new Date("2026-06-19T21:05:00.000Z");

function message(overrides: Partial<CilIngressMessage> = {}): CilIngressMessage {
  return {
    channel: "imessage",
    messageId: "44323",
    sender: "+16315228615",
    timestamp: "2026-06-19T21:00:16.654Z",
    body: "[CIL-INCIDENT]\n\ncorrelationId=demo-002\nworker=codex-ide-01\nreason=CODEX_USAGE_RESET_AVAILABLE\ntask=Email Search",
    ...overrides,
  };
}

describe("CilMessageIngressMonitor", () => {
  it("defaults to test-only mode with 15s polling, 10m lookback, one sender, and CIL commands", () => {
    const monitor = new CilMessageIngressMonitor({ reader: () => [], publish: () => undefined });

    expect(monitor.name).toBe("CilMessageIngressMonitor");
    expect(monitor.mode).toBe("test-only");
    expect(monitor.pollIntervalMs).toBe(15_000);
    expect(monitor.lookbackMs).toBe(10 * 60 * 1000);
    expect(CIL_MESSAGE_INGRESS_DEFAULTS.allowedSenders).toEqual(["+16315228615"]);
    expect(CIL_MESSAGE_INGRESS_DEFAULTS.allowedCommands).toEqual([
      "[CIL-PING]",
      "[CIL-INCIDENT]",
      "[CIL-RESET]",
      "[CIL-RECOVERED]",
    ]);
  });

  it("parses the demo CIL incident command into an operator decision payload", () => {
    expect(parseCilCommand(message().body, "imessage")).toEqual({
      type: "CIL_INCIDENT",
      correlationId: "demo-002",
      worker: "codex-ide-01",
      reason: "CODEX_USAGE_RESET_AVAILABLE",
      task: "Email Search",
      source: "imessage",
      requiresHumanDecision: true,
    });
  });

  it("parses the operator one-line CIL incident command", () => {
    expect(
      parseCilCommand(
        "[CIL-INCIDENT] correlationId=demo-006 worker=codex-ide-01 reason=CODEX_USAGE_RESET_AVAILABLE task=Email Search",
        "imessage",
      ),
    ).toEqual({
      type: "CIL_INCIDENT",
      correlationId: "demo-006",
      worker: "codex-ide-01",
      reason: "CODEX_USAGE_RESET_AVAILABLE",
      task: "Email Search",
      source: "imessage",
      requiresHumanDecision: true,
    });
  });

  it("formats the expected worker-capacity response and CIL-PONG", () => {
    expect(
      formatCilCommandResponse({
        type: "CIL_PING",
        source: "imessage",
        requiresHumanDecision: false,
      }),
    ).toBe("[CIL-PONG]");

    const parsed = parseCilCommand(message().body, "imessage");
    expect(parsed && formatCilCommandResponse(parsed)).toBe(
      [
        "[WORKER_CAPACITY_EXHAUSTED]",
        "Codex worker capacity exhausted. Operator action may be required.",
        "",
        "CorrelationId: demo-002",
        "Worker: codex-ide-01",
        "Task: Email Search",
        "",
        "Choices:",
        "RESET",
        "REDUCE",
        "REROUTE",
        "CANCEL",
      ].join("\n"),
    );
  });

  it("publishes accepted commands and health without exposing message body", async () => {
    const publications: CilMonitorPublication[] = [];
    const monitor = new CilMessageIngressMonitor({
      now: () => now,
      reader: () => [message()],
      publish: (subject, payload) => {
        publications.push({ subject, payload });
      },
    });

    const result = await monitor.pollOnce();

    expect(result.accepted).toBe(1);
    expect(result.rejected).toBe(0);
    expect(publications.map((item) => item.subject)).toEqual([
      CIL_GATEWAY_COMMAND_SUBJECTS.received,
      CIL_GATEWAY_COMMAND_SUBJECTS.health,
    ]);
    expect(publications[0].payload).toMatchObject({
      monitor: "CilMessageIngressMonitor",
      mode: "test-only",
      type: "CIL_INCIDENT",
      source: "host-imessage-bridge",
      sender: "+16315228615",
      channel: "imessage",
      messageId: "44323",
      correlationId: "demo-002",
      worker: "codex-ide-01",
      reason: "CODEX_USAGE_RESET_AVAILABLE",
      task: "Email Search",
      timestamp: "2026-06-19T21:00:16.654Z",
      receivedAt: "2026-06-19T21:05:00.000Z",
      command: {
        type: "CIL_INCIDENT",
        correlationId: "demo-002",
        worker: "codex-ide-01",
        reason: "CODEX_USAGE_RESET_AVAILABLE",
        task: "Email Search",
        source: "imessage",
        requiresHumanDecision: true,
      },
      message: {
        channel: "imessage",
        messageId: "44323",
        sender: "+16315228615",
        timestamp: "2026-06-19T21:00:16.654Z",
      },
    });
    expect(publications[0].payload.bodyHash).toEqual(expect.any(String));
    expect(JSON.stringify(publications[0].payload)).not.toContain("Email Search\n");
    expect(publications[1].payload).toMatchObject({
      status: "ok",
      accepted: 1,
      rejected: 0,
      lookbackMs: 600_000,
      pollIntervalMs: 15_000,
    });
  });

  it("rejects non-CIL personal messages, non-allowlisted senders, stale messages, and duplicates", async () => {
    const monitor = new CilMessageIngressMonitor({
      now: () => now,
      reader: () => [],
      publish: () => undefined,
    });

    expect(monitor.evaluateMessage(message({ body: "hello" }), now)).toEqual({
      ok: false,
      reason: "missing-cil-prefix",
      dedupeKey: expect.any(String),
    });
    expect(monitor.evaluateMessage(message({ sender: "+15551234567" }), now)).toEqual({
      ok: false,
      reason: "sender-not-allowed",
      dedupeKey: expect.any(String),
    });
    expect(monitor.evaluateMessage(message({ isGroup: true }), now)).toEqual({
      ok: false,
      reason: "group-not-allowed",
      dedupeKey: expect.any(String),
    });
    expect(
      monitor.evaluateMessage(message({ timestamp: "2026-06-19T20:00:00.000Z" }), now),
    ).toEqual({
      ok: false,
      reason: "outside-lookback",
      dedupeKey: expect.any(String),
    });

    expect(monitor.evaluateMessage(message(), now)).toMatchObject({ ok: true });
    expect(monitor.evaluateMessage(message(), now)).toEqual({
      ok: false,
      reason: "duplicate",
      dedupeKey: expect.any(String),
    });
  });

  it("publishes allowlisted non-CIL direct messages to the direct iMessage subject", async () => {
    const publications: CilMonitorPublication[] = [];
    const monitor = new CilMessageIngressMonitor({
      now: () => now,
      reader: () => [message({ body: "Hello OC" })],
      publish: (subject, payload) => {
        publications.push({ subject, payload });
      },
      normalMessages: { enabled: true },
    });

    const result = await monitor.pollOnce();

    expect(result.accepted).toBe(1);
    expect(result.rejected).toBe(0);
    expect(publications.map((item) => item.subject)).toEqual([
      IMESSAGE_DIRECT_MESSAGE_SUBJECTS.received,
      CIL_GATEWAY_COMMAND_SUBJECTS.health,
    ]);
    expect(publications[0].payload).toMatchObject({
      type: "IMESSAGE_DIRECT_MESSAGE",
      source: "host-imessage-bridge",
      sender: "+16315228615",
      channel: "imessage",
      messageId: "44323",
      sessionKey: IMESSAGE_DIRECT_SESSION_KEY,
      body: "Hello OC",
    });
  });

  it("rejects normal messages that match recently sent outbound reply hashes", async () => {
    const publications: CilMonitorPublication[] = [];
    const outboundEchoBody = "OC outbound bridge synthetic test";
    const monitor = new CilMessageIngressMonitor({
      now: () => now,
      reader: () => [message({ body: outboundEchoBody })],
      publish: (subject, payload) => {
        publications.push({ subject, payload });
      },
      normalMessages: {
        enabled: true,
        ignoredBodyHashes: new Set([hashNormalizedBody(outboundEchoBody)]),
      },
    });

    const result = await monitor.pollOnce();

    expect(result.accepted).toBe(0);
    expect(result.rejected).toBe(1);
    expect(result.rejections[0]?.reason).toBe("outbound-echo");
    expect(publications.map((item) => item.subject)).toEqual([
      CIL_GATEWAY_COMMAND_SUBJECTS.rejected,
      CIL_GATEWAY_COMMAND_SUBJECTS.health,
    ]);
  });

  it("does not republish the same rejected row every poll", async () => {
    const publications: CilMonitorPublication[] = [];
    const monitor = new CilMessageIngressMonitor({
      now: () => now,
      reader: () => [message({ body: "[CIL-NOPE]" })],
      publish: (subject, payload) => {
        publications.push({ subject, payload });
      },
    });

    const first = await monitor.pollOnce();
    const second = await monitor.pollOnce();

    expect(first.rejected).toBe(1);
    expect(second.rejected).toBe(1);
    expect(publications.map((item) => item.subject)).toEqual([
      CIL_GATEWAY_COMMAND_SUBJECTS.rejected,
      CIL_GATEWAY_COMMAND_SUBJECTS.health,
      CIL_GATEWAY_COMMAND_SUBJECTS.health,
    ]);
  });

  it("dedupes by channel, messageId, sender, timestamp, and normalized body hash", () => {
    const base = createCilIngressDedupeKey(message());
    expect(createCilIngressDedupeKey(message({ channel: "bluebubbles" }))).not.toBe(base);
    expect(createCilIngressDedupeKey(message({ messageId: "bb-1" }))).not.toBe(base);
    expect(createCilIngressDedupeKey(message({ sender: "+1 (631) 522-8615" }))).toBe(base);
    expect(createCilIngressDedupeKey(message({ timestamp: "2026-06-19T21:00:17.000Z" }))).not.toBe(
      base,
    );
    expect(createCilIngressDedupeKey(message({ body: "[CIL-PING]" }))).not.toBe(base);
  });
});
