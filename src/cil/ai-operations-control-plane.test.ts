import { describe, expect, it } from "vitest";
import { type Publication } from "./ai-incident-coordinator.ts";
import {
  AI_OPS_PUBLICATIONS,
  AI_OPS_SUBSCRIPTIONS,
  AiOperationsControlPlane,
  isAiOperationsControlPlaneEnabled,
} from "./ai-operations-control-plane.ts";

function createControlPlane(now = new Date("2026-06-19T17:16:00.000Z")) {
  const publications: Publication[] = [];
  const controlPlane = new AiOperationsControlPlane({
    now: () => now,
    publish: (subject, payload) => {
      publications.push({ subject, payload });
    },
  });
  return { controlPlane, publications };
}

describe("AiOperationsControlPlane", () => {
  it("tracks workers from heartbeats and exposes dashboard worker summaries", async () => {
    const { controlPlane, publications } = createControlPlane();

    const result = await controlPlane.handleSubject(AI_OPS_SUBSCRIPTIONS.workerHeartbeat, {
      workerId: "codex-worker-1",
      state: "degraded",
      activeTasks: ["task-a"],
      suspendedTasks: ["task-b"],
    });

    expect(controlPlane.getWorker("codex-worker-1")).toMatchObject({
      workerId: "codex-worker-1",
      state: "degraded",
      activeTasks: ["task-a"],
      suspendedTasks: ["task-b"],
    });
    expect(result.dashboard.workerSummary.degraded).toBe(1);
    expect(publications).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          subject: AI_OPS_PUBLICATIONS.auditEvent,
          payload: expect.objectContaining({
            eventType: "worker_heartbeat",
            workerId: "codex-worker-1",
          }),
        }),
      ]),
    );
  });

  it("aggregates AI incidents and metrics into P1/P2/P3/P4 dashboard buckets", async () => {
    const { controlPlane } = createControlPlane();

    await controlPlane.handleSubject(AI_OPS_SUBSCRIPTIONS.aiClientIncident, {
      correlationId: "corr-auth",
      reason: "AUTH_OR_QUOTA_FAILURE",
      workerId: "worker-a",
    });
    await controlPlane.handleSubject(AI_OPS_SUBSCRIPTIONS.aiClientIncident, {
      correlationId: "corr-rate",
      reason: "RATE_LIMITED",
      workerId: "worker-b",
    });
    await controlPlane.handleSubject(AI_OPS_SUBSCRIPTIONS.aiClientIncident, {
      correlationId: "corr-window",
      reason: "CONTEXT_WINDOW_EXCEEDED",
      workerId: "worker-c",
    });
    await controlPlane.handleSubject(AI_OPS_SUBSCRIPTIONS.aiMetrics, {
      activeWorkers: 2,
      degradedWorkers: 1,
      resetAvailableCount: 1,
      resetConsumedCount: 0,
    });

    const dashboard = controlPlane.getDashboard();
    expect(dashboard.incidentsBySeverity).toEqual({ P1: 0, P2: 1, P3: 1, P4: 1 });
    expect(dashboard.latestMetrics).toMatchObject({ activeWorkers: 2, degradedWorkers: 1 });

    await controlPlane.handleSubject(AI_OPS_SUBSCRIPTIONS.recoveredIncident, {
      correlationId: "corr-rate",
    });
    expect(controlPlane.getDashboard().incidentsBySeverity).toEqual({ P1: 0, P2: 1, P3: 0, P4: 1 });
  });

  it("requires operator approval to consume usage resets and records governance history", async () => {
    const { controlPlane, publications } = createControlPlane();
    await controlPlane.recordMetrics({ resetAvailableCount: 1, resetConsumedCount: 0 });

    await controlPlane.recordUsageResetApproval({
      approvalId: "approval-1",
      correlationId: "corr-reset",
      operatorId: "operator-a",
      approved: true,
      notes: "Use reset for approved recovery.",
    });

    expect(controlPlane.getUsageResetGovernance()).toMatchObject({
      resetsAvailable: 0,
      resetsConsumed: 1,
      approvalHistory: [
        expect.objectContaining({
          approvalId: "approval-1",
          approved: true,
          resetAvailableBefore: 1,
          resetConsumedAfter: 1,
        }),
      ],
    });
    expect(publications).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          subject: AI_OPS_PUBLICATIONS.operatorDecision,
          payload: expect.objectContaining({ type: "usage-reset", approvalId: "approval-1" }),
        }),
        expect.objectContaining({
          subject: AI_OPS_PUBLICATIONS.auditEvent,
          payload: expect.objectContaining({
            eventType: "reset_approval",
            correlationId: "corr-reset",
          }),
        }),
      ]),
    );
  });

  it("rejects reset consumption when no reset is available", async () => {
    const { controlPlane } = createControlPlane();

    await expect(
      controlPlane.recordUsageResetApproval({
        approvalId: "approval-denied",
        correlationId: "corr-reset-empty",
        operatorId: "operator-a",
        approved: true,
      }),
    ).rejects.toThrow("no resets are available");
  });

  it("reconciles suspended tasks on worker recovery and resumes only approved tasks", async () => {
    const { controlPlane, publications } = createControlPlane();
    await controlPlane.recordWorkerHeartbeat({
      workerId: "worker-recovery",
      state: "suspended",
      activeTasks: ["task-active"],
      suspendedTasks: ["task-resume", "task-hold", "task-cancel"],
    });
    await controlPlane.recordRecoveryApproval({
      workerId: "worker-recovery",
      taskId: "task-resume",
      decision: "resume",
      operatorId: "operator-a",
    });
    await controlPlane.recordRecoveryApproval({
      workerId: "worker-recovery",
      taskId: "task-cancel",
      decision: "cancel",
      operatorId: "operator-a",
    });

    await controlPlane.handleSubject(AI_OPS_SUBSCRIPTIONS.workerRecovered, {
      workerId: "worker-recovery",
      correlationId: "corr-recovery",
    });

    expect(controlPlane.getWorker("worker-recovery")).toMatchObject({
      state: "online",
      activeTasks: ["task-active", "task-resume"],
      suspendedTasks: ["task-hold"],
    });
    expect(publications).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          subject: AI_OPS_PUBLICATIONS.auditEvent,
          payload: expect.objectContaining({
            eventType: "worker_recovered",
            workerId: "worker-recovery",
          }),
        }),
        expect.objectContaining({
          subject: AI_OPS_PUBLICATIONS.auditEvent,
          payload: expect.objectContaining({
            eventType: "recovery_reconciled",
            details: expect.objectContaining({
              resumedTasks: ["task-resume"],
              heldTasks: ["task-hold"],
            }),
          }),
        }),
        expect.objectContaining({
          subject: AI_OPS_PUBLICATIONS.operatorDecision,
          payload: expect.objectContaining({ type: "recovery-resume", taskId: "task-resume" }),
        }),
      ]),
    );
  });

  it("publishes and audits reroute and reduction operator decisions", async () => {
    const { controlPlane, publications } = createControlPlane();

    await controlPlane.recordRecoveryApproval({
      workerId: "worker-route",
      taskId: "task-reroute",
      decision: "reroute",
      operatorId: "operator-a",
      correlationId: "corr-route",
    });
    await controlPlane.recordRecoveryApproval({
      workerId: "worker-route",
      taskId: "task-reduce",
      decision: "reduce",
      operatorId: "operator-a",
      correlationId: "corr-route",
    });

    expect(publications).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          payload: expect.objectContaining({ eventType: "reroute", taskId: "task-reroute" }),
        }),
        expect.objectContaining({
          payload: expect.objectContaining({ eventType: "reduction", taskId: "task-reduce" }),
        }),
      ]),
    );
  });

  it("is feature-flagged off unless explicitly enabled", () => {
    expect(isAiOperationsControlPlaneEnabled({})).toBe(false);
    expect(
      isAiOperationsControlPlaneEnabled({ ENABLE_OC_AI_OPERATIONS_CONTROL_PLANE: "false" }),
    ).toBe(false);
    expect(isAiOperationsControlPlaneEnabled({ ENABLE_OC_AI_OPERATIONS_CONTROL_PLANE: "1" })).toBe(
      true,
    );
    expect(
      isAiOperationsControlPlaneEnabled({ ENABLE_OC_AI_OPERATIONS_CONTROL_PLANE: "true" }),
    ).toBe(true);
  });
});
