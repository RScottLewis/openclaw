import { describe, expect, it } from "vitest";
import { type Publication } from "./ai-incident-coordinator.ts";
import {
  AI_OPS_PUBLICATIONS,
  AI_OPS_SUBSCRIPTIONS,
  AiOperationsControlPlane,
} from "./ai-operations-control-plane.ts";
import { CIL_GATEWAY_COMMAND_SUBJECTS } from "./cil-message-ingress-monitor.ts";
import {
  AI_OPS_NATS_PUBLICATIONS,
  AI_OPS_NATS_SUBSCRIPTIONS,
  attachAiOpsNatsBoundary,
  createAiOpsNatsBoundary,
  type AiOpsNatsBus,
} from "./nats-adapter-boundary.ts";

describe("AI operations NATS adapter boundary", () => {
  it("declares the subscribed and published subjects without owning transport", () => {
    expect(AI_OPS_NATS_SUBSCRIPTIONS).toEqual([
      "cil.worker.heartbeat",
      "cil.worker.recovered",
      "cil.metrics.ai",
      "cil.incident.ai_client",
      "cil.incident.recovered",
      "cil.gateway.command.received",
    ]);
    expect(AI_OPS_NATS_PUBLICATIONS).toEqual([
      "oc.operator.decision",
      "oc.audit.event",
      "oc.notice.human",
    ]);
  });

  it("routes subscribed messages into the transport-neutral control plane", async () => {
    const publications: Publication[] = [];
    const controlPlane = new AiOperationsControlPlane({
      now: () => new Date("2026-06-19T17:22:00.000Z"),
      publish: (subject, payload) => {
        publications.push({ subject, payload });
      },
    });
    const boundary = createAiOpsNatsBoundary(controlPlane);

    const result = await boundary.handleMessage(AI_OPS_SUBSCRIPTIONS.workerHeartbeat, {
      workerId: "worker-nats",
      state: "online",
      activeTasks: ["task-1"],
    });

    expect(result.dashboard.workerSummary.online).toBe(1);
    expect(publications).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          subject: AI_OPS_PUBLICATIONS.auditEvent,
          payload: expect.objectContaining({
            eventType: "worker_heartbeat",
            workerId: "worker-nats",
          }),
        }),
      ]),
    );
  });

  it("attaches subscriptions to a provided bus adapter", async () => {
    const handlers = new Map<
      string,
      (subject: string, payload: Record<string, unknown>) => Promise<void>
    >();
    const bus: AiOpsNatsBus = {
      publish: () => undefined,
      subscribe: (subject, handler) => {
        handlers.set(subject, handler);
      },
    };
    const controlPlane = new AiOperationsControlPlane({ publish: () => undefined });

    await attachAiOpsNatsBoundary(bus, createAiOpsNatsBoundary(controlPlane));

    expect([...handlers.keys()]).toEqual([...AI_OPS_NATS_SUBSCRIPTIONS]);
  });

  it("acknowledges CIL ping commands with an internal CIL-PONG audit event", async () => {
    const publications: Publication[] = [];
    const controlPlane = new AiOperationsControlPlane({
      now: () => new Date("2026-06-19T17:22:00.000Z"),
      publish: (subject, payload) => {
        publications.push({ subject, payload });
      },
    });
    const boundary = createAiOpsNatsBoundary(controlPlane, {
      now: () => new Date("2026-06-19T17:22:00.000Z"),
      publish: (subject, payload) => {
        publications.push({ subject, payload });
      },
    });

    const result = await boundary.handleMessage(CIL_GATEWAY_COMMAND_SUBJECTS.received, {
      type: "CIL_PING",
      source: "host-imessage-bridge",
      sender: "+16315228615",
      channel: "imessage",
      messageId: "44353",
      timestamp: "2026-06-19T17:53:19.000Z",
      bodyHash: "hash",
      receivedAt: "2026-06-19T17:53:20.000Z",
    });

    expect(result.publications).toEqual([
      expect.objectContaining({
        subject: AI_OPS_PUBLICATIONS.auditEvent,
        payload: expect.objectContaining({
          eventType: "cil_command_acknowledged",
          details: expect.objectContaining({ response: "[CIL-PONG]" }),
        }),
      }),
    ]);
    expect(publications).toEqual(result.publications);
  });

  it("routes CIL incidents through the incident coordinator and classifies reset capacity", async () => {
    const publications: Publication[] = [];
    const controlPlane = new AiOperationsControlPlane({
      now: () => new Date("2026-06-19T17:22:00.000Z"),
      publish: (subject, payload) => {
        publications.push({ subject, payload });
      },
    });
    const boundary = createAiOpsNatsBoundary(controlPlane, {
      now: () => new Date("2026-06-19T17:22:00.000Z"),
      publish: (subject, payload) => {
        publications.push({ subject, payload });
      },
    });

    const result = await boundary.handleMessage(CIL_GATEWAY_COMMAND_SUBJECTS.received, {
      type: "CIL_INCIDENT",
      source: "host-imessage-bridge",
      sender: "+16315228615",
      channel: "imessage",
      messageId: "44354",
      correlationId: "demo-006",
      worker: "codex-ide-01",
      reason: "CODEX_USAGE_RESET_AVAILABLE",
      task: "Email Search",
      timestamp: "2026-06-19T17:53:19.000Z",
      bodyHash: "hash",
      receivedAt: "2026-06-19T17:53:20.000Z",
    });

    expect(result.dashboard.openIncidents).toEqual([
      expect.objectContaining({
        correlationId: "demo-006",
        reason: "CODEX_USAGE_RESET_AVAILABLE",
        workerIds: ["codex-ide-01"],
      }),
    ]);
    expect(publications).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          subject: "oc.notice.human",
          payload: expect.objectContaining({
            correlationId: "demo-006",
            operatorClassification: "WORKER_CAPACITY_EXHAUSTED",
            choices: ["use-reset", "reroute", "reduce", "cancel"],
            requiresHumanDecision: true,
          }),
        }),
      ]),
    );
  });

  it("rejects malformed CIL gateway command payloads safely", async () => {
    const controlPlane = new AiOperationsControlPlane({ publish: () => undefined });
    const boundary = createAiOpsNatsBoundary(controlPlane);

    await expect(
      boundary.handleMessage(CIL_GATEWAY_COMMAND_SUBJECTS.received, {
        source: "host-imessage-bridge",
        body: "do not log me",
      }),
    ).rejects.toThrow("Unsupported CIL command payload");
  });
});
