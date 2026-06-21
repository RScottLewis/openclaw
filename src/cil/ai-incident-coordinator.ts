export const ENABLE_OC_AI_INCIDENT_COORDINATOR = "ENABLE_OC_AI_INCIDENT_COORDINATOR" as const;

export const CIL_AI_INCIDENT_SUBJECTS = {
  aiClientIncident: "cil.incident.ai_client",
  degradedTaskResult: "cil.task.result.degraded",
  recoveredIncident: "cil.incident.recovered",
  codexStateChanged: "codex.state.changed",
  codexUsageResetAvailable: "codex.usage.reset.available",
} as const;

export const OC_AI_INCIDENT_PUBLICATIONS = {
  retry: "cil.task.request.retry",
  reduce: "cil.task.request.reduce",
  reroute: "cil.task.request.reroute",
  humanNotice: "oc.notice.human",
  majorIncident: "oc.incident.major",
  auditEvent: "oc.audit.event",
} as const;

export const AI_INCIDENT_STATES = [
  "NEW",
  "ACKNOWLEDGED",
  "INVESTIGATING",
  "WAITING_FOR_OPERATOR",
  "RECOVERING",
  "RESOLVED",
  "FAILED",
] as const;

export type AiIncidentState = (typeof AI_INCIDENT_STATES)[number];

export const AI_INCIDENT_REASONS = [
  "RATE_LIMITED",
  "OPENAI_SERVICE_UNAVAILABLE",
  "CONTEXT_WINDOW_EXCEEDED",
  "TOKEN_BUDGET_EXCEEDED",
  "RESPONSE_TRUNCATED",
  "AUTH_OR_QUOTA_FAILURE",
  "TOOL_TIMEOUT",
  "MALFORMED_MODEL_OUTPUT",
  "CODEX_USAGE_RESET_AVAILABLE",
  "UNKNOWN_AI_CLIENT_FAILURE",
] as const;

export type AiIncidentReason = (typeof AI_INCIDENT_REASONS)[number];

export const CAPACITY_DOMAINS = [
  "worker",
  "control_plane",
  "provider",
  "auth_profile",
  "gateway",
  "unknown",
] as const;

export type CapacityDomain = (typeof CAPACITY_DOMAINS)[number];

export const OPERATOR_CLASSIFICATIONS = [
  "WORKER_CAPACITY_EXHAUSTED",
  "CONTROL_PLANE_COOLDOWN",
  "PROVIDER_QUOTA_EXHAUSTED",
  "AUTH_PROFILE_COOLDOWN",
  "GATEWAY_PROTECTION",
  "UNKNOWN_CAPACITY_LIMIT",
] as const;

export type OperatorClassification = (typeof OPERATOR_CLASSIFICATIONS)[number];

export type CapacityClassification = {
  capacityDomain: CapacityDomain;
  operatorClassification: OperatorClassification;
  recoveryExpectation: string;
  requiresHumanDecision: boolean;
};

export type AiIncidentAction =
  | "retry"
  | "retry-then-reroute"
  | "reduce"
  | "continuation-request"
  | "escalate"
  | "repair-attempt"
  | "operator-approval-required"
  | "p2-incident";

export const AI_INCIDENT_DECISION_MATRIX: Record<AiIncidentReason, AiIncidentAction> = {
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
};

export const OPERATOR_RESET_CHOICES = ["use-reset", "reroute", "reduce", "cancel"] as const;

export type OperatorResetChoice = (typeof OPERATOR_RESET_CHOICES)[number];

export type AiIncidentInput = {
  correlationId: string;
  reason: AiIncidentReason;
  taskId?: string;
  workerId?: string;
  workerIds?: string[];
  message?: string;
  occurredAt?: string;
  openAiUnavailableSince?: string;
  fallbackPathsExhausted?: boolean;
  quotaFailureCount?: number;
  metadata?: Record<string, unknown>;
};

export type AiIncidentRecord = {
  correlationId: string;
  state: AiIncidentState;
  reason: AiIncidentReason;
  action: AiIncidentAction;
  taskId?: string;
  workerIds: string[];
  retryCount: number;
  createdAt: string;
  updatedAt: string;
  lastMessage?: string;
  capacityDomain: CapacityDomain;
  operatorClassification: OperatorClassification;
  recoveryExpectation: string;
  requiresHumanDecision: boolean;
  metadata?: Record<string, unknown>;
};

export type HumanNotice = CapacityClassification & {
  correlationId: string;
  status: "requires_decision" | "escalated";
  summary: string;
  choices?: OperatorResetChoice[];
};

export type AuditEvent = {
  correlationId: string;
  eventType:
    | "state_change"
    | "retry_requested"
    | "operator_decision"
    | "reset_consumption_decision"
    | "routing_decision"
    | "major_incident_opened";
  previousState?: AiIncidentState;
  nextState?: AiIncidentState;
  reason?: AiIncidentReason;
  action?: AiIncidentAction;
  decision?: OperatorResetChoice;
  subject?: string;
  actor: "oc" | "operator";
  timestamp: string;
  details?: Record<string, unknown>;
};

export type MajorIncidentNotice = {
  correlationId: string;
  severity: "P1";
  reason: string;
  openedAt: string;
  impactedWorkers: string[];
  itilPractice: "Major Incident Management";
};

export type Publication = {
  subject: string;
  payload: Record<string, unknown>;
};

export type PublishFn = (subject: string, payload: Record<string, unknown>) => void | Promise<void>;

export type AiIncidentCoordinatorOptions = {
  publish: PublishFn;
  now?: () => Date;
  openAiUnavailableMajorAfterMs?: number;
  repeatedQuotaFailureThreshold?: number;
};

export type AiIncidentHandleResult = {
  incident: AiIncidentRecord;
  publications: Publication[];
};

export function isAiIncidentCoordinatorEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env[ENABLE_OC_AI_INCIDENT_COORDINATOR] === "1" ||
    env[ENABLE_OC_AI_INCIDENT_COORDINATOR] === "true"
  );
}

export class OcAiIncidentCoordinator {
  private readonly publish: PublishFn;
  private readonly now: () => Date;
  private readonly openAiUnavailableMajorAfterMs: number;
  private readonly repeatedQuotaFailureThreshold: number;
  private readonly incidents = new Map<string, AiIncidentRecord>();
  private readonly majorIncidentCorrelationIds = new Set<string>();

  constructor(options: AiIncidentCoordinatorOptions) {
    this.publish = options.publish;
    this.now = options.now ?? (() => new Date());
    this.openAiUnavailableMajorAfterMs = options.openAiUnavailableMajorAfterMs ?? 15 * 60 * 1000;
    this.repeatedQuotaFailureThreshold = options.repeatedQuotaFailureThreshold ?? 3;
  }

  getIncident(correlationId: string): AiIncidentRecord | undefined {
    return this.incidents.get(correlationId);
  }

  async handleSubject(subject: string, payload: AiIncidentInput): Promise<AiIncidentHandleResult> {
    if (subject === CIL_AI_INCIDENT_SUBJECTS.recoveredIncident) {
      return this.markRecovered(payload);
    }

    if (subject === CIL_AI_INCIDENT_SUBJECTS.codexUsageResetAvailable) {
      return this.handleIncident({ ...payload, reason: "CODEX_USAGE_RESET_AVAILABLE" });
    }

    return this.handleIncident(payload);
  }

  async handleIncident(input: AiIncidentInput): Promise<AiIncidentHandleResult> {
    const publications: Publication[] = [];
    const created = this.ensureIncident(input);
    const action = AI_INCIDENT_DECISION_MATRIX[input.reason];
    let incident = { ...created, action, reason: input.reason, updatedAt: this.isoNow() };
    this.incidents.set(incident.correlationId, incident);

    publications.push(...(await this.transition(incident, "ACKNOWLEDGED", input.reason)));
    incident = this.requireIncident(input.correlationId);

    if (input.reason === "CODEX_USAGE_RESET_AVAILABLE") {
      publications.push(...(await this.transition(incident, "WAITING_FOR_OPERATOR", input.reason)));
      incident = this.requireIncident(input.correlationId);
      const notice = createUsageResetHumanNotice(input.correlationId);
      publications.push(
        await this.publishAndRemember(OC_AI_INCIDENT_PUBLICATIONS.humanNotice, notice),
      );
      return { incident, publications };
    }

    publications.push(...(await this.transition(incident, "INVESTIGATING", input.reason)));
    incident = this.requireIncident(input.correlationId);
    publications.push(...(await this.applyDecision(incident, input)));
    incident = this.requireIncident(input.correlationId);
    if (isRecoveryAction(incident.action)) {
      publications.push(...(await this.transition(incident, "RECOVERING", input.reason)));
      incident = this.requireIncident(input.correlationId);
    }

    const major = createMajorIncidentNoticeIfNeeded(incident, input, {
      now: this.now(),
      openAiUnavailableMajorAfterMs: this.openAiUnavailableMajorAfterMs,
      repeatedQuotaFailureThreshold: this.repeatedQuotaFailureThreshold,
    });
    if (major && !this.majorIncidentCorrelationIds.has(input.correlationId)) {
      this.majorIncidentCorrelationIds.add(input.correlationId);
      publications.push(
        await this.publishAndRemember(OC_AI_INCIDENT_PUBLICATIONS.majorIncident, major),
      );
      publications.push(
        await this.audit({
          correlationId: input.correlationId,
          eventType: "major_incident_opened",
          actor: "oc",
          reason: input.reason,
          action: incident.action,
          details: { severity: major.severity, majorReason: major.reason },
        }),
      );
    }

    return { incident, publications };
  }

  async recordOperatorDecision(
    correlationId: string,
    decision: OperatorResetChoice,
  ): Promise<AiIncidentHandleResult> {
    if (!OPERATOR_RESET_CHOICES.includes(decision)) {
      throw new Error(`Unsupported operator decision: ${decision}`);
    }

    const incident = this.requireIncident(correlationId);
    const publications: Publication[] = [];
    publications.push(
      await this.audit({
        correlationId,
        eventType: "operator_decision",
        actor: "operator",
        decision,
        reason: incident.reason,
        action: incident.action,
      }),
    );
    publications.push(
      await this.audit({
        correlationId,
        eventType: "reset_consumption_decision",
        actor: "operator",
        decision,
        reason: incident.reason,
        action: incident.action,
        details: { resetWillBeConsumed: decision === "use-reset" },
      }),
    );

    if (decision === "cancel") {
      publications.push(
        ...(await this.transition(incident, "FAILED", incident.reason, { decision })),
      );
      return { incident: this.requireIncident(correlationId), publications };
    }

    publications.push(
      ...(await this.transition(incident, "RECOVERING", incident.reason, { decision })),
    );
    const subject = operatorDecisionSubject(decision);
    if (subject) {
      publications.push(
        await this.publishAndRemember(subject, {
          correlationId,
          decision,
          taskId: incident.taskId,
        }),
      );
    }
    return { incident: this.requireIncident(correlationId), publications };
  }

  private async markRecovered(input: AiIncidentInput): Promise<AiIncidentHandleResult> {
    const incident = this.ensureIncident(input);
    const publications = await this.transition(incident, "RESOLVED", input.reason);
    return { incident: this.requireIncident(input.correlationId), publications };
  }

  private ensureIncident(input: AiIncidentInput): AiIncidentRecord {
    const existing = this.incidents.get(input.correlationId);
    const workerIds = Array.from(
      new Set([...(existing?.workerIds ?? []), ...collectWorkerIds(input)]),
    );
    const timestamp = this.isoNow();
    const classification = classifyAiIncidentCapacity(input.reason, input.metadata);
    const incident: AiIncidentRecord = {
      correlationId: input.correlationId,
      state: existing?.state ?? "NEW",
      reason: input.reason,
      action: AI_INCIDENT_DECISION_MATRIX[input.reason],
      taskId: input.taskId ?? existing?.taskId,
      workerIds,
      retryCount: existing?.retryCount ?? 0,
      createdAt: existing?.createdAt ?? input.occurredAt ?? timestamp,
      updatedAt: timestamp,
      lastMessage: input.message ?? existing?.lastMessage,
      ...classification,
      metadata: { ...existing?.metadata, ...input.metadata, ...classification },
    };
    this.incidents.set(input.correlationId, incident);
    return incident;
  }

  private async applyDecision(
    incident: AiIncidentRecord,
    input: AiIncidentInput,
  ): Promise<Publication[]> {
    const publications: Publication[] = [];
    const basePayload = {
      correlationId: incident.correlationId,
      taskId: incident.taskId,
      reason: input.reason,
      action: incident.action,
      capacityDomain: incident.capacityDomain,
      operatorClassification: incident.operatorClassification,
      recoveryExpectation: incident.recoveryExpectation,
      requiresHumanDecision: incident.requiresHumanDecision,
    };

    switch (incident.action) {
      case "retry":
      case "retry-then-reroute":
        this.incidents.set(incident.correlationId, {
          ...incident,
          retryCount: incident.retryCount + 1,
        });
        publications.push(
          await this.publishAndRemember(OC_AI_INCIDENT_PUBLICATIONS.retry, basePayload),
        );
        publications.push(
          await this.audit({
            correlationId: incident.correlationId,
            eventType: "retry_requested",
            actor: "oc",
            reason: input.reason,
            action: incident.action,
            details: { retryCount: incident.retryCount + 1 },
          }),
        );
        if (incident.action === "retry-then-reroute") {
          publications.push(
            await this.publishAndRemember(OC_AI_INCIDENT_PUBLICATIONS.reroute, basePayload),
          );
        }
        break;
      case "reduce":
        publications.push(
          await this.publishAndRemember(OC_AI_INCIDENT_PUBLICATIONS.reduce, basePayload),
        );
        break;
      case "continuation-request":
        publications.push(
          await this.publishAndRemember(OC_AI_INCIDENT_PUBLICATIONS.retry, {
            ...basePayload,
            continuation: true,
          }),
        );
        break;
      case "repair-attempt":
        publications.push(
          await this.publishAndRemember(OC_AI_INCIDENT_PUBLICATIONS.retry, {
            ...basePayload,
            repair: true,
          }),
        );
        break;
      case "escalate":
      case "p2-incident":
        publications.push(
          await this.publishAndRemember(OC_AI_INCIDENT_PUBLICATIONS.humanNotice, {
            correlationId: incident.correlationId,
            status: "escalated",
            summary: operatorFacingSummary(incident.operatorClassification),
            capacityDomain: incident.capacityDomain,
            operatorClassification: incident.operatorClassification,
            recoveryExpectation: incident.recoveryExpectation,
            requiresHumanDecision: incident.requiresHumanDecision,
          }),
        );
        break;
      case "operator-approval-required":
        break;
      default:
        assertNever(incident.action);
    }

    for (const publication of publications.filter(
      (item) => item.subject !== OC_AI_INCIDENT_PUBLICATIONS.auditEvent,
    )) {
      publications.push(
        await this.audit({
          correlationId: incident.correlationId,
          eventType: "routing_decision",
          actor: "oc",
          reason: input.reason,
          action: incident.action,
          subject: publication.subject,
        }),
      );
    }

    return publications;
  }

  private async transition(
    incident: AiIncidentRecord,
    nextState: AiIncidentState,
    reason: AiIncidentReason,
    details?: Record<string, unknown>,
  ): Promise<Publication[]> {
    if (incident.state === nextState) {
      return [];
    }

    const previousState = incident.state;
    const next = { ...incident, state: nextState, updatedAt: this.isoNow() };
    this.incidents.set(incident.correlationId, next);
    return [
      await this.audit({
        correlationId: incident.correlationId,
        eventType: "state_change",
        actor: "oc",
        previousState,
        nextState,
        reason,
        action: incident.action,
        details,
      }),
    ];
  }

  private async audit(event: Omit<AuditEvent, "timestamp">): Promise<Publication> {
    return this.publishAndRemember(OC_AI_INCIDENT_PUBLICATIONS.auditEvent, {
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

  private requireIncident(correlationId: string): AiIncidentRecord {
    const incident = this.incidents.get(correlationId);
    if (!incident) {
      throw new Error(`Unknown AI incident correlationId: ${correlationId}`);
    }
    return incident;
  }

  private isoNow(): string {
    return this.now().toISOString();
  }
}

export function createUsageResetHumanNotice(correlationId: string): HumanNotice {
  const classification = classifyAiIncidentCapacity("CODEX_USAGE_RESET_AVAILABLE");
  return {
    correlationId,
    status: "requires_decision",
    summary: operatorFacingSummary(classification.operatorClassification),
    choices: [...OPERATOR_RESET_CHOICES],
    ...classification,
  };
}

export function classifyAiIncidentCapacity(
  reason: AiIncidentReason,
  metadata?: Record<string, unknown>,
): CapacityClassification {
  const explicit = explicitCapacityClassification(metadata);
  if (explicit) {
    return explicit;
  }

  switch (reason) {
    case "CODEX_USAGE_RESET_AVAILABLE":
      return {
        capacityDomain: "worker",
        operatorClassification: "WORKER_CAPACITY_EXHAUSTED",
        recoveryExpectation: "Operator action may be required before the worker resumes.",
        requiresHumanDecision: true,
      };
    case "RATE_LIMITED":
      return {
        capacityDomain: "control_plane",
        operatorClassification: "CONTROL_PLANE_COOLDOWN",
        recoveryExpectation: "Automatic recovery is expected after the cooldown window expires.",
        requiresHumanDecision: false,
      };
    case "AUTH_OR_QUOTA_FAILURE":
      return {
        capacityDomain: "provider",
        operatorClassification: "PROVIDER_QUOTA_EXHAUSTED",
        recoveryExpectation:
          "Recovery depends on upstream provider quota, billing, or credential availability.",
        requiresHumanDecision: false,
      };
    default:
      return {
        capacityDomain: "unknown",
        operatorClassification: "UNKNOWN_CAPACITY_LIMIT",
        recoveryExpectation:
          "Investigate the incident reason and latest provider/control-plane telemetry.",
        requiresHumanDecision: false,
      };
  }
}

export function operatorFacingSummary(classification: OperatorClassification): string {
  switch (classification) {
    case "WORKER_CAPACITY_EXHAUSTED":
      return "[WORKER_CAPACITY_EXHAUSTED] Codex usage exhausted. Operator action may be required.";
    case "CONTROL_PLANE_COOLDOWN":
      return "[CONTROL_PLANE_COOLDOWN] OC entered temporary cooldown due to model/provider failover. Automatic recovery expected.";
    case "PROVIDER_QUOTA_EXHAUSTED":
      return "[PROVIDER_QUOTA_EXHAUSTED] OpenAI provider quota unavailable. Recovery depends on upstream provider capacity.";
    case "AUTH_PROFILE_COOLDOWN":
      return "[AUTH_PROFILE_COOLDOWN] Auth profile temporarily unusable. Fallback model selection may be active.";
    case "GATEWAY_PROTECTION":
      return "[GATEWAY_PROTECTION] Gateway protection throttled the request. Retry after the protection window.";
    case "UNKNOWN_CAPACITY_LIMIT":
      return "[UNKNOWN_CAPACITY_LIMIT] Capacity limit source is unknown. Investigate worker, control-plane, provider, and gateway telemetry.";
    default:
      assertNever(classification);
  }
}

function explicitCapacityClassification(
  metadata?: Record<string, unknown>,
): CapacityClassification | null {
  const capacityDomain = metadata?.capacityDomain;
  const operatorClassification = metadata?.operatorClassification;
  const recoveryExpectation = metadata?.recoveryExpectation;
  const requiresHumanDecision = metadata?.requiresHumanDecision;
  if (
    !isCapacityDomain(capacityDomain) ||
    !isOperatorClassification(operatorClassification) ||
    typeof recoveryExpectation !== "string" ||
    typeof requiresHumanDecision !== "boolean"
  ) {
    return null;
  }
  return {
    capacityDomain,
    operatorClassification,
    recoveryExpectation,
    requiresHumanDecision,
  };
}

function isCapacityDomain(value: unknown): value is CapacityDomain {
  return typeof value === "string" && CAPACITY_DOMAINS.includes(value as CapacityDomain);
}

function isOperatorClassification(value: unknown): value is OperatorClassification {
  return (
    typeof value === "string" && OPERATOR_CLASSIFICATIONS.includes(value as OperatorClassification)
  );
}

export function createMajorIncidentNoticeIfNeeded(
  incident: AiIncidentRecord,
  input: AiIncidentInput,
  options: {
    now: Date;
    openAiUnavailableMajorAfterMs: number;
    repeatedQuotaFailureThreshold: number;
  },
): MajorIncidentNotice | null {
  const workerIds = Array.from(new Set([...incident.workerIds, ...collectWorkerIds(input)]));
  const reason = majorIncidentReason(input, workerIds, options);
  if (!reason) {
    return null;
  }

  return {
    correlationId: incident.correlationId,
    severity: "P1",
    reason,
    openedAt: options.now.toISOString(),
    impactedWorkers: workerIds,
    itilPractice: "Major Incident Management",
  };
}

function majorIncidentReason(
  input: AiIncidentInput,
  workerIds: string[],
  options: {
    now: Date;
    openAiUnavailableMajorAfterMs: number;
    repeatedQuotaFailureThreshold: number;
  },
): string | null {
  if (workerIds.length >= 3) {
    return "3 or more workers failed";
  }
  if ((input.quotaFailureCount ?? 0) >= options.repeatedQuotaFailureThreshold) {
    return "Repeated quota failures";
  }
  if (input.reason === "OPENAI_SERVICE_UNAVAILABLE" && input.openAiUnavailableSince) {
    const unavailableSince = Date.parse(input.openAiUnavailableSince);
    if (
      Number.isFinite(unavailableSince) &&
      options.now.getTime() - unavailableSince > options.openAiUnavailableMajorAfterMs
    ) {
      return "OpenAI unavailable for more than 15 minutes";
    }
  }
  if (input.fallbackPathsExhausted) {
    return "All fallback paths exhausted";
  }
  return null;
}

function isRecoveryAction(action: AiIncidentAction): boolean {
  return (
    action === "retry" ||
    action === "retry-then-reroute" ||
    action === "reduce" ||
    action === "continuation-request" ||
    action === "repair-attempt"
  );
}

function operatorDecisionSubject(decision: OperatorResetChoice): string | null {
  switch (decision) {
    case "use-reset":
      return OC_AI_INCIDENT_PUBLICATIONS.retry;
    case "reroute":
      return OC_AI_INCIDENT_PUBLICATIONS.reroute;
    case "reduce":
      return OC_AI_INCIDENT_PUBLICATIONS.reduce;
    case "cancel":
      return null;
    default:
      assertNever(decision);
  }
}

function collectWorkerIds(input: AiIncidentInput): string[] {
  return [input.workerId, ...(input.workerIds ?? [])].filter((value): value is string =>
    Boolean(value),
  );
}

function assertNever(value: never): never {
  throw new Error(`Unhandled AI incident value: ${String(value)}`);
}
