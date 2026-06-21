import { describe, expect, it } from "vitest";
import {
  AI_INCIDENT_DECISION_MATRIX,
  CIL_AI_INCIDENT_SUBJECTS,
  OC_AI_INCIDENT_PUBLICATIONS,
  OcAiIncidentCoordinator,
  classifyAiIncidentCapacity,
  createUsageResetHumanNotice,
  isAiIncidentCoordinatorEnabled,
  operatorFacingSummary,
  type AiIncidentReason,
  type Publication,
} from "./ai-incident-coordinator.ts";

function createCoordinator(now = new Date("2026-06-19T16:35:00.000Z")) {
  const publications: Publication[] = [];
  const coordinator = new OcAiIncidentCoordinator({
    now: () => now,
    publish: (subject, payload) => {
      publications.push({ subject, payload });
    },
  });
  return { coordinator, publications };
}

describe("OcAiIncidentCoordinator", () => {
  it("implements the configured AI incident decision matrix", () => {
    expect(AI_INCIDENT_DECISION_MATRIX).toEqual({
      RATE_LIMITED: "retry",
      OPENAI_SERVICE_UNAVAILABLE: "retry-then-reroute",
      CONTEXT_WINDOW_EXCEEDED: "reduce",
      TOKEN_BUDGET_EXCEEDED: "reduce",
      RESPONSE_TRUNCATED: "continuation-request",
      AUTH_OR_QUOTA_FAILURE: "escalate",
      TOOL_TIMEOUT: "retry",
      MALFORMED_MODEL_OUTPUT: "repair-attempt",
      CODEX_USAGE_RESET_AVAILABLE: "operator-approval-required",
      UNKNOWN_AI_CLIENT_FAILURE: "p2-incident",
    });
  });

  it("maps legacy incident reasons to additive capacity-domain classifications", () => {
    const expected: Array<
      [
        AiIncidentReason,
        ReturnType<typeof classifyAiIncidentCapacity>["capacityDomain"],
        ReturnType<typeof classifyAiIncidentCapacity>["operatorClassification"],
      ]
    > = [
      ["RATE_LIMITED", "control_plane", "CONTROL_PLANE_COOLDOWN"],
      ["AUTH_OR_QUOTA_FAILURE", "provider", "PROVIDER_QUOTA_EXHAUSTED"],
      ["CODEX_USAGE_RESET_AVAILABLE", "worker", "WORKER_CAPACITY_EXHAUSTED"],
      ["OPENAI_SERVICE_UNAVAILABLE", "unknown", "UNKNOWN_CAPACITY_LIMIT"],
      ["CONTEXT_WINDOW_EXCEEDED", "unknown", "UNKNOWN_CAPACITY_LIMIT"],
      ["TOKEN_BUDGET_EXCEEDED", "unknown", "UNKNOWN_CAPACITY_LIMIT"],
      ["RESPONSE_TRUNCATED", "unknown", "UNKNOWN_CAPACITY_LIMIT"],
      ["TOOL_TIMEOUT", "unknown", "UNKNOWN_CAPACITY_LIMIT"],
      ["MALFORMED_MODEL_OUTPUT", "unknown", "UNKNOWN_CAPACITY_LIMIT"],
      ["UNKNOWN_AI_CLIENT_FAILURE", "unknown", "UNKNOWN_CAPACITY_LIMIT"],
    ];

    for (const [reason, capacityDomain, operatorClassification] of expected) {
      expect(classifyAiIncidentCapacity(reason)).toMatchObject({
        capacityDomain,
        operatorClassification,
      });
    }
  });

  it("accepts explicit capacity classification metadata for precise operator notices", () => {
    expect(
      classifyAiIncidentCapacity("RATE_LIMITED", {
        capacityDomain: "auth_profile",
        operatorClassification: "AUTH_PROFILE_COOLDOWN",
        recoveryExpectation: "Fallback model selection active.",
        requiresHumanDecision: false,
      }),
    ).toEqual({
      capacityDomain: "auth_profile",
      operatorClassification: "AUTH_PROFILE_COOLDOWN",
      recoveryExpectation: "Fallback model selection active.",
      requiresHumanDecision: false,
    });
  });

  it("formats operator-facing capacity classifications", () => {
    expect(operatorFacingSummary("CONTROL_PLANE_COOLDOWN")).toContain("[CONTROL_PLANE_COOLDOWN]");
    expect(operatorFacingSummary("WORKER_CAPACITY_EXHAUSTED")).toContain("Codex usage exhausted");
  });

  it("routes rate-limited incidents to retry and audits state changes plus retry", async () => {
    const { coordinator, publications } = createCoordinator();

    const result = await coordinator.handleSubject(CIL_AI_INCIDENT_SUBJECTS.aiClientIncident, {
      correlationId: "corr-retry-1",
      taskId: "task-1",
      workerId: "worker-a",
      reason: "RATE_LIMITED",
    });

    expect(result.incident.state).toBe("RECOVERING");
    expect(result.incident.retryCount).toBe(1);
    expect(result.incident).toMatchObject({
      capacityDomain: "control_plane",
      operatorClassification: "CONTROL_PLANE_COOLDOWN",
      requiresHumanDecision: false,
    });
    expect(publications.map((item) => item.subject)).toContain(OC_AI_INCIDENT_PUBLICATIONS.retry);
    expect(publications).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          subject: OC_AI_INCIDENT_PUBLICATIONS.auditEvent,
          payload: expect.objectContaining({
            eventType: "state_change",
            previousState: "NEW",
            nextState: "ACKNOWLEDGED",
          }),
        }),
        expect.objectContaining({
          subject: OC_AI_INCIDENT_PUBLICATIONS.auditEvent,
          payload: expect.objectContaining({
            eventType: "state_change",
            previousState: "ACKNOWLEDGED",
            nextState: "INVESTIGATING",
          }),
        }),
        expect.objectContaining({
          subject: OC_AI_INCIDENT_PUBLICATIONS.auditEvent,
          payload: expect.objectContaining({
            eventType: "retry_requested",
            details: { retryCount: 1 },
          }),
        }),
      ]),
    );
  });

  it("stops retry loops and asks the operator when Codex usage reset is available", async () => {
    const { coordinator, publications } = createCoordinator();

    const result = await coordinator.handleSubject(
      CIL_AI_INCIDENT_SUBJECTS.codexUsageResetAvailable,
      {
        correlationId: "corr-reset-1",
        taskId: "task-reset",
        reason: "RATE_LIMITED",
      },
    );

    expect(result.incident.state).toBe("WAITING_FOR_OPERATOR");
    expect(result.incident.reason).toBe("CODEX_USAGE_RESET_AVAILABLE");
    expect(publications.map((item) => item.subject)).not.toContain(
      OC_AI_INCIDENT_PUBLICATIONS.retry,
    );
    expect(publications).toContainEqual({
      subject: OC_AI_INCIDENT_PUBLICATIONS.humanNotice,
      payload: createUsageResetHumanNotice("corr-reset-1"),
    });
    expect(result.incident).toMatchObject({
      capacityDomain: "worker",
      operatorClassification: "WORKER_CAPACITY_EXHAUSTED",
      requiresHumanDecision: true,
    });
  });

  it("logs operator decisions and reset consumption choices before recovery routing", async () => {
    const { coordinator, publications } = createCoordinator();
    await coordinator.handleSubject(CIL_AI_INCIDENT_SUBJECTS.codexUsageResetAvailable, {
      correlationId: "corr-reset-2",
      taskId: "task-reset",
      reason: "CODEX_USAGE_RESET_AVAILABLE",
    });

    const result = await coordinator.recordOperatorDecision("corr-reset-2", "reroute");

    expect(result.incident.state).toBe("RECOVERING");
    expect(publications).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          subject: OC_AI_INCIDENT_PUBLICATIONS.auditEvent,
          payload: expect.objectContaining({ eventType: "operator_decision", decision: "reroute" }),
        }),
        expect.objectContaining({
          subject: OC_AI_INCIDENT_PUBLICATIONS.auditEvent,
          payload: expect.objectContaining({
            eventType: "reset_consumption_decision",
            decision: "reroute",
          }),
        }),
        expect.objectContaining({
          subject: OC_AI_INCIDENT_PUBLICATIONS.reroute,
          payload: expect.objectContaining({ correlationId: "corr-reset-2", decision: "reroute" }),
        }),
      ]),
    );
  });

  it("opens a P1 major incident when three or more workers fail", async () => {
    const { coordinator, publications } = createCoordinator();

    await coordinator.handleSubject(CIL_AI_INCIDENT_SUBJECTS.degradedTaskResult, {
      correlationId: "corr-major-1",
      taskId: "task-major",
      workerIds: ["worker-a", "worker-b", "worker-c"],
      reason: "TOOL_TIMEOUT",
    });

    expect(publications).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          subject: OC_AI_INCIDENT_PUBLICATIONS.majorIncident,
          payload: expect.objectContaining({ severity: "P1", reason: "3 or more workers failed" }),
        }),
        expect.objectContaining({
          subject: OC_AI_INCIDENT_PUBLICATIONS.auditEvent,
          payload: expect.objectContaining({ eventType: "major_incident_opened" }),
        }),
      ]),
    );
  });

  it("resolves incidents on recovery events", async () => {
    const { coordinator } = createCoordinator();
    await coordinator.handleSubject(CIL_AI_INCIDENT_SUBJECTS.aiClientIncident, {
      correlationId: "corr-recovered-1",
      reason: "TOOL_TIMEOUT",
    });

    const result = await coordinator.handleSubject(CIL_AI_INCIDENT_SUBJECTS.recoveredIncident, {
      correlationId: "corr-recovered-1",
      reason: "TOOL_TIMEOUT",
    });

    expect(result.incident.state).toBe("RESOLVED");
  });

  it("is feature-flagged off unless explicitly enabled", () => {
    expect(isAiIncidentCoordinatorEnabled({})).toBe(false);
    expect(isAiIncidentCoordinatorEnabled({ ENABLE_OC_AI_INCIDENT_COORDINATOR: "false" })).toBe(
      false,
    );
    expect(isAiIncidentCoordinatorEnabled({ ENABLE_OC_AI_INCIDENT_COORDINATOR: "1" })).toBe(true);
    expect(isAiIncidentCoordinatorEnabled({ ENABLE_OC_AI_INCIDENT_COORDINATOR: "true" })).toBe(
      true,
    );
  });
});
