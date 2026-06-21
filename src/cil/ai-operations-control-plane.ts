import {
  OC_AI_INCIDENT_PUBLICATIONS,
  type AiIncidentInput,
  type AiIncidentReason,
  type Publication,
  type PublishFn,
} from "./ai-incident-coordinator.ts";

export const ENABLE_OC_AI_OPERATIONS_CONTROL_PLANE =
  "ENABLE_OC_AI_OPERATIONS_CONTROL_PLANE" as const;

export const AI_OPS_SUBSCRIPTIONS = {
  workerHeartbeat: "cil.worker.heartbeat",
  workerRecovered: "cil.worker.recovered",
  aiMetrics: "cil.metrics.ai",
  aiClientIncident: "cil.incident.ai_client",
  recoveredIncident: "cil.incident.recovered",
} as const;

export const AI_OPS_PUBLICATIONS = {
  operatorDecision: "oc.operator.decision",
  auditEvent: OC_AI_INCIDENT_PUBLICATIONS.auditEvent,
} as const;

export const WORKER_STATES = ["online", "degraded", "recovering", "offline", "suspended"] as const;
export type WorkerState = (typeof WORKER_STATES)[number];

export const INCIDENT_SEVERITIES = ["P1", "P2", "P3", "P4"] as const;
export type IncidentSeverity = (typeof INCIDENT_SEVERITIES)[number];

export const RECOVERY_DECISIONS = ["resume", "hold", "reroute", "reduce", "cancel"] as const;
export type RecoveryDecision = (typeof RECOVERY_DECISIONS)[number];

export type WorkerHeartbeat = {
  workerId: string;
  state: WorkerState;
  lastHeartbeat?: string;
  activeTasks?: string[];
  suspendedTasks?: string[];
  metadata?: Record<string, unknown>;
};

export type WorkerRecoveredEvent = {
  workerId: string;
  recoveredAt?: string;
  taskIds?: string[];
  correlationId?: string;
  metadata?: Record<string, unknown>;
};

export type WorkerRecord = {
  workerId: string;
  state: WorkerState;
  lastHeartbeat: string;
  activeTasks: string[];
  suspendedTasks: string[];
  updatedAt: string;
  metadata?: Record<string, unknown>;
};

export type AiMetricsEvent = {
  timestamp?: string;
  activeWorkers?: number;
  degradedWorkers?: number;
  pendingTasks?: number;
  suspendedTasks?: number;
  retryRate?: number;
  rerouteRate?: number;
  reduceRate?: number;
  resetAvailableCount?: number;
  resetConsumedCount?: number;
  metadata?: Record<string, unknown>;
};

export type DashboardIncident = {
  correlationId: string;
  severity: IncidentSeverity;
  reason: AiIncidentReason;
  status: "open" | "recovered";
  workerIds: string[];
  openedAt: string;
  updatedAt: string;
};

export type IncidentDashboardSnapshot = {
  generatedAt: string;
  incidentsBySeverity: Record<IncidentSeverity, number>;
  openIncidents: DashboardIncident[];
  workerSummary: Record<WorkerState, number>;
  latestMetrics?: AiMetricsEvent;
};

export type UsageResetApproval = {
  approvalId: string;
  correlationId: string;
  operatorId: string;
  approved: boolean;
  decidedAt: string;
  resetAvailableBefore: number;
  resetConsumedAfter: number;
  notes?: string;
};

export type UsageResetGovernanceState = {
  resetsAvailable: number;
  resetsConsumed: number;
  approvalHistory: UsageResetApproval[];
};

export type RecoveryApproval = {
  taskId: string;
  workerId: string;
  decision: RecoveryDecision;
  operatorId: string;
  decidedAt: string;
  correlationId?: string;
  notes?: string;
};

export type ReconciledRecovery = {
  workerId: string;
  resumedTasks: string[];
  heldTasks: string[];
  reroutedTasks: string[];
  reducedTasks: string[];
  canceledTasks: string[];
};

export type OpsAuditEvent = {
  eventType:
    | "worker_heartbeat"
    | "incident_dashboard_updated"
    | "operator_decision"
    | "reset_approval"
    | "reroute"
    | "reduction"
    | "worker_recovered"
    | "recovery_reconciled";
  correlationId?: string;
  workerId?: string;
  taskId?: string;
  actor: "oc" | "operator" | "worker";
  timestamp: string;
  details?: Record<string, unknown>;
};

export type AiOperationsControlPlaneOptions = {
  publish: PublishFn;
  now?: () => Date;
};

export type AiOperationsHandleResult = {
  publications: Publication[];
  dashboard: IncidentDashboardSnapshot;
};

export function isAiOperationsControlPlaneEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env[ENABLE_OC_AI_OPERATIONS_CONTROL_PLANE] === "1" ||
    env[ENABLE_OC_AI_OPERATIONS_CONTROL_PLANE] === "true"
  );
}

export class AiOperationsControlPlane {
  private readonly publish: PublishFn;
  private readonly now: () => Date;
  private readonly workers = new Map<string, WorkerRecord>();
  private readonly incidents = new Map<string, DashboardIncident>();
  private readonly recoveryApprovals = new Map<string, RecoveryApproval>();
  private latestMetrics: AiMetricsEvent | undefined;
  private usageResetGovernance: UsageResetGovernanceState = {
    resetsAvailable: 0,
    resetsConsumed: 0,
    approvalHistory: [],
  };

  constructor(options: AiOperationsControlPlaneOptions) {
    this.publish = options.publish;
    this.now = options.now ?? (() => new Date());
  }

  getWorker(workerId: string): WorkerRecord | undefined {
    return this.workers.get(workerId);
  }

  listWorkers(): WorkerRecord[] {
    return [...this.workers.values()].sort((a, b) => a.workerId.localeCompare(b.workerId));
  }

  getUsageResetGovernance(): UsageResetGovernanceState {
    return {
      ...this.usageResetGovernance,
      approvalHistory: [...this.usageResetGovernance.approvalHistory],
    };
  }

  getDashboard(): IncidentDashboardSnapshot {
    const generatedAt = this.isoNow();
    const openIncidents = [...this.incidents.values()]
      .filter((incident) => incident.status === "open")
      .sort((a, b) => a.severity.localeCompare(b.severity) || a.openedAt.localeCompare(b.openedAt));

    return {
      generatedAt,
      incidentsBySeverity: countIncidentsBySeverity(openIncidents),
      openIncidents,
      workerSummary: countWorkersByState([...this.workers.values()]),
      latestMetrics: this.latestMetrics,
    };
  }

  async handleSubject(
    subject: string,
    payload: Record<string, unknown>,
  ): Promise<AiOperationsHandleResult> {
    const publications: Publication[] = [];

    switch (subject) {
      case AI_OPS_SUBSCRIPTIONS.workerHeartbeat:
        publications.push(...(await this.recordWorkerHeartbeat(payload as WorkerHeartbeat)));
        break;
      case AI_OPS_SUBSCRIPTIONS.workerRecovered:
        publications.push(...(await this.reconcileWorkerRecovery(payload as WorkerRecoveredEvent)));
        break;
      case AI_OPS_SUBSCRIPTIONS.aiMetrics:
        publications.push(...(await this.recordMetrics(payload as AiMetricsEvent)));
        break;
      case AI_OPS_SUBSCRIPTIONS.aiClientIncident:
        publications.push(...(await this.recordIncident(payload as AiIncidentInput)));
        break;
      case AI_OPS_SUBSCRIPTIONS.recoveredIncident:
        publications.push(
          ...(await this.recordIncidentRecovered(
            payload as Pick<AiIncidentInput, "correlationId">,
          )),
        );
        break;
      default:
        throw new Error(`Unsupported AI operations subject: ${subject}`);
    }

    return { publications, dashboard: this.getDashboard() };
  }

  async recordWorkerHeartbeat(heartbeat: WorkerHeartbeat): Promise<Publication[]> {
    const timestamp = heartbeat.lastHeartbeat ?? this.isoNow();
    const existing = this.workers.get(heartbeat.workerId);
    this.workers.set(heartbeat.workerId, {
      workerId: heartbeat.workerId,
      state: heartbeat.state,
      lastHeartbeat: timestamp,
      activeTasks: [...(heartbeat.activeTasks ?? existing?.activeTasks ?? [])],
      suspendedTasks: [...(heartbeat.suspendedTasks ?? existing?.suspendedTasks ?? [])],
      updatedAt: this.isoNow(),
      metadata: { ...existing?.metadata, ...heartbeat.metadata },
    });

    return [
      await this.audit({
        eventType: "worker_heartbeat",
        actor: "worker",
        workerId: heartbeat.workerId,
        details: {
          state: heartbeat.state,
          activeTasks: heartbeat.activeTasks,
          suspendedTasks: heartbeat.suspendedTasks,
        },
      }),
    ];
  }

  async recordMetrics(metrics: AiMetricsEvent): Promise<Publication[]> {
    this.latestMetrics = { ...metrics, timestamp: metrics.timestamp ?? this.isoNow() };
    if (typeof metrics.resetAvailableCount === "number") {
      this.usageResetGovernance.resetsAvailable = metrics.resetAvailableCount;
    }
    if (typeof metrics.resetConsumedCount === "number") {
      this.usageResetGovernance.resetsConsumed = metrics.resetConsumedCount;
    }

    return [
      await this.audit({
        eventType: "incident_dashboard_updated",
        actor: "oc",
        details: { metrics: this.latestMetrics },
      }),
    ];
  }

  async recordIncident(input: AiIncidentInput): Promise<Publication[]> {
    const existing = this.incidents.get(input.correlationId);
    this.incidents.set(input.correlationId, {
      correlationId: input.correlationId,
      severity: severityForReason(input.reason),
      reason: input.reason,
      status: "open",
      workerIds: Array.from(new Set([...(existing?.workerIds ?? []), ...collectWorkerIds(input)])),
      openedAt: existing?.openedAt ?? input.occurredAt ?? this.isoNow(),
      updatedAt: this.isoNow(),
    });

    return [
      await this.audit({
        eventType: "incident_dashboard_updated",
        actor: "oc",
        correlationId: input.correlationId,
        details: { reason: input.reason, severity: severityForReason(input.reason) },
      }),
    ];
  }

  async recordIncidentRecovered(
    input: Pick<AiIncidentInput, "correlationId">,
  ): Promise<Publication[]> {
    const existing = this.incidents.get(input.correlationId);
    if (existing) {
      this.incidents.set(input.correlationId, {
        ...existing,
        status: "recovered",
        updatedAt: this.isoNow(),
      });
    }

    return [
      await this.audit({
        eventType: "incident_dashboard_updated",
        actor: "oc",
        correlationId: input.correlationId,
        details: { status: "recovered" },
      }),
    ];
  }

  async recordRecoveryApproval(
    approval: Omit<RecoveryApproval, "decidedAt"> & { decidedAt?: string },
  ): Promise<Publication[]> {
    const decidedAt = approval.decidedAt ?? this.isoNow();
    const record: RecoveryApproval = { ...approval, decidedAt };
    this.recoveryApprovals.set(taskApprovalKey(approval.workerId, approval.taskId), record);

    const publications = [
      await this.publishAndRemember(AI_OPS_PUBLICATIONS.operatorDecision, {
        type: "recovery",
        ...record,
      }),
      await this.audit({
        eventType: "operator_decision",
        actor: "operator",
        workerId: approval.workerId,
        taskId: approval.taskId,
        correlationId: approval.correlationId,
        details: { decision: approval.decision, notes: approval.notes },
      }),
    ];

    if (approval.decision === "reroute") {
      publications.push(
        await this.audit({
          eventType: "reroute",
          actor: "operator",
          workerId: approval.workerId,
          taskId: approval.taskId,
          correlationId: approval.correlationId,
        }),
      );
    }
    if (approval.decision === "reduce") {
      publications.push(
        await this.audit({
          eventType: "reduction",
          actor: "operator",
          workerId: approval.workerId,
          taskId: approval.taskId,
          correlationId: approval.correlationId,
        }),
      );
    }

    return publications;
  }

  async recordUsageResetApproval(input: {
    approvalId: string;
    correlationId: string;
    operatorId: string;
    approved: boolean;
    notes?: string;
  }): Promise<Publication[]> {
    const resetAvailableBefore = this.usageResetGovernance.resetsAvailable;
    if (input.approved && this.usageResetGovernance.resetsAvailable <= 0) {
      throw new Error("Cannot approve usage reset: no resets are available");
    }
    if (input.approved) {
      this.usageResetGovernance.resetsAvailable -= 1;
      this.usageResetGovernance.resetsConsumed += 1;
    }

    const approval: UsageResetApproval = {
      ...input,
      decidedAt: this.isoNow(),
      resetAvailableBefore,
      resetConsumedAfter: this.usageResetGovernance.resetsConsumed,
    };
    this.usageResetGovernance.approvalHistory.push(approval);

    return [
      await this.publishAndRemember(AI_OPS_PUBLICATIONS.operatorDecision, {
        type: "usage-reset",
        ...approval,
      }),
      await this.audit({
        eventType: "reset_approval",
        actor: "operator",
        correlationId: input.correlationId,
        details: approval,
      }),
    ];
  }

  async reconcileWorkerRecovery(event: WorkerRecoveredEvent): Promise<Publication[]> {
    const worker = this.workers.get(event.workerId) ?? {
      workerId: event.workerId,
      state: "recovering" as const,
      lastHeartbeat: this.isoNow(),
      activeTasks: [],
      suspendedTasks: [],
      updatedAt: this.isoNow(),
    };
    const candidateTasks = event.taskIds?.length ? event.taskIds : worker.suspendedTasks;
    const reconciled: ReconciledRecovery = {
      workerId: event.workerId,
      resumedTasks: [],
      heldTasks: [],
      reroutedTasks: [],
      reducedTasks: [],
      canceledTasks: [],
    };

    for (const taskId of candidateTasks) {
      const approval = this.recoveryApprovals.get(taskApprovalKey(event.workerId, taskId));
      switch (approval?.decision) {
        case "resume":
          reconciled.resumedTasks.push(taskId);
          break;
        case "reroute":
          reconciled.reroutedTasks.push(taskId);
          break;
        case "reduce":
          reconciled.reducedTasks.push(taskId);
          break;
        case "cancel":
          reconciled.canceledTasks.push(taskId);
          break;
        case "hold":
        case undefined:
          reconciled.heldTasks.push(taskId);
          break;
      }
    }

    const remainingSuspended = worker.suspendedTasks.filter(
      (taskId) =>
        !reconciled.resumedTasks.includes(taskId) && !reconciled.canceledTasks.includes(taskId),
    );
    const activeTasks = Array.from(new Set([...worker.activeTasks, ...reconciled.resumedTasks]));
    this.workers.set(event.workerId, {
      ...worker,
      state: "online",
      activeTasks,
      suspendedTasks: remainingSuspended,
      lastHeartbeat: event.recoveredAt ?? this.isoNow(),
      updatedAt: this.isoNow(),
      metadata: { ...worker.metadata, ...event.metadata },
    });

    const publications: Publication[] = [
      await this.audit({
        eventType: "worker_recovered",
        actor: "worker",
        workerId: event.workerId,
        correlationId: event.correlationId,
        details: { recoveredAt: event.recoveredAt, taskIds: candidateTasks },
      }),
      await this.audit({
        eventType: "recovery_reconciled",
        actor: "oc",
        workerId: event.workerId,
        correlationId: event.correlationId,
        details: reconciled,
      }),
    ];

    for (const taskId of reconciled.resumedTasks) {
      publications.push(
        await this.publishAndRemember(AI_OPS_PUBLICATIONS.operatorDecision, {
          type: "recovery-resume",
          workerId: event.workerId,
          taskId,
          correlationId: event.correlationId,
        }),
      );
    }

    return publications;
  }

  private async audit(event: Omit<OpsAuditEvent, "timestamp">): Promise<Publication> {
    return this.publishAndRemember(AI_OPS_PUBLICATIONS.auditEvent, {
      ...event,
      timestamp: this.isoNow(),
    });
  }

  private async publishAndRemember(
    subject: string,
    payload: Record<string, unknown>,
  ): Promise<Publication> {
    await this.publish(subject, payload);
    return { subject, payload };
  }

  private isoNow(): string {
    return this.now().toISOString();
  }
}

export function severityForReason(reason: AiIncidentReason): IncidentSeverity {
  switch (reason) {
    case "AUTH_OR_QUOTA_FAILURE":
    case "UNKNOWN_AI_CLIENT_FAILURE":
      return "P2";
    case "OPENAI_SERVICE_UNAVAILABLE":
    case "RATE_LIMITED":
    case "TOOL_TIMEOUT":
      return "P3";
    case "CONTEXT_WINDOW_EXCEEDED":
    case "TOKEN_BUDGET_EXCEEDED":
    case "RESPONSE_TRUNCATED":
    case "MALFORMED_MODEL_OUTPUT":
    case "CODEX_USAGE_RESET_AVAILABLE":
      return "P4";
    default:
      assertNever(reason);
  }
}

function countIncidentsBySeverity(
  incidents: DashboardIncident[],
): Record<IncidentSeverity, number> {
  return {
    P1: incidents.filter((incident) => incident.severity === "P1").length,
    P2: incidents.filter((incident) => incident.severity === "P2").length,
    P3: incidents.filter((incident) => incident.severity === "P3").length,
    P4: incidents.filter((incident) => incident.severity === "P4").length,
  };
}

function countWorkersByState(workers: WorkerRecord[]): Record<WorkerState, number> {
  return {
    online: workers.filter((worker) => worker.state === "online").length,
    degraded: workers.filter((worker) => worker.state === "degraded").length,
    recovering: workers.filter((worker) => worker.state === "recovering").length,
    offline: workers.filter((worker) => worker.state === "offline").length,
    suspended: workers.filter((worker) => worker.state === "suspended").length,
  };
}

function collectWorkerIds(input: AiIncidentInput): string[] {
  return [input.workerId, ...(input.workerIds ?? [])].filter((value): value is string =>
    Boolean(value),
  );
}

function taskApprovalKey(workerId: string, taskId: string): string {
  return `${workerId}:${taskId}`;
}

function assertNever(value: never): never {
  throw new Error(`Unhandled AI operations value: ${String(value)}`);
}
