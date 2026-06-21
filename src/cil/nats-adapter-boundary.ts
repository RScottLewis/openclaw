import {
  OC_AI_INCIDENT_PUBLICATIONS,
  OcAiIncidentCoordinator,
  operatorFacingSummary,
  type AiIncidentInput,
  type Publication,
  type PublishFn,
} from "./ai-incident-coordinator.ts";
import {
  AI_OPS_PUBLICATIONS,
  AI_OPS_SUBSCRIPTIONS,
  AiOperationsControlPlane,
  type AiOperationsHandleResult,
} from "./ai-operations-control-plane.ts";
import {
  CIL_GATEWAY_COMMAND_SUBJECTS,
  formatCilCommandResponse,
  type CilParsedCommand,
} from "./cil-message-ingress-monitor.ts";

export type NatsMessageHandler = (
  subject: string,
  payload: Record<string, unknown>,
) => Promise<void>;

export type AiOpsNatsBoundary = {
  subscriptions: readonly string[];
  publications: readonly string[];
  handleMessage(
    subject: string,
    payload: Record<string, unknown>,
  ): Promise<AiOperationsHandleResult>;
};

export type AiOpsNatsBoundaryOptions = {
  incidentCoordinator?: OcAiIncidentCoordinator;
  publish?: PublishFn;
  now?: () => Date;
};

export type AiOpsNatsBus = {
  publish(subject: string, payload: Record<string, unknown>): void | Promise<void>;
  subscribe(subject: string, handler: NatsMessageHandler): void | Promise<void>;
};

export const AI_OPS_NATS_SUBSCRIPTIONS = [
  AI_OPS_SUBSCRIPTIONS.workerHeartbeat,
  AI_OPS_SUBSCRIPTIONS.workerRecovered,
  AI_OPS_SUBSCRIPTIONS.aiMetrics,
  AI_OPS_SUBSCRIPTIONS.aiClientIncident,
  AI_OPS_SUBSCRIPTIONS.recoveredIncident,
  CIL_GATEWAY_COMMAND_SUBJECTS.received,
] as const;

export const AI_OPS_NATS_PUBLICATIONS = [
  AI_OPS_PUBLICATIONS.operatorDecision,
  AI_OPS_PUBLICATIONS.auditEvent,
  OC_AI_INCIDENT_PUBLICATIONS.humanNotice,
] as const;

export function createAiOpsNatsBoundary(
  controlPlane: AiOperationsControlPlane,
  options: AiOpsNatsBoundaryOptions = {},
): AiOpsNatsBoundary {
  const incidentCoordinator =
    options.incidentCoordinator ??
    new OcAiIncidentCoordinator({
      publish: options.publish ?? (() => undefined),
      now: options.now,
    });
  return {
    subscriptions: AI_OPS_NATS_SUBSCRIPTIONS,
    publications: AI_OPS_NATS_PUBLICATIONS,
    handleMessage: async (subject, payload) => {
      if (subject === CIL_GATEWAY_COMMAND_SUBJECTS.received) {
        return handleCilGatewayCommand(controlPlane, incidentCoordinator, payload, options);
      }
      return controlPlane.handleSubject(subject, payload);
    },
  };
}

export async function attachAiOpsNatsBoundary(
  bus: AiOpsNatsBus,
  boundary: AiOpsNatsBoundary,
): Promise<void> {
  for (const subject of boundary.subscriptions) {
    await bus.subscribe(subject, async (messageSubject, payload) => {
      await boundary.handleMessage(messageSubject, payload);
    });
  }
}

async function handleCilGatewayCommand(
  controlPlane: AiOperationsControlPlane,
  incidentCoordinator: OcAiIncidentCoordinator,
  payload: Record<string, unknown>,
  options: AiOpsNatsBoundaryOptions,
): Promise<AiOperationsHandleResult> {
  const command = extractCilCommand(payload);
  if (!command) {
    throw new Error("Unsupported CIL command payload");
  }

  if (command.type === "CIL_PING") {
    const publication = await publishAndRemember(options.publish, AI_OPS_PUBLICATIONS.auditEvent, {
      eventType: "cil_command_acknowledged",
      actor: "oc",
      timestamp: (options.now?.() ?? new Date()).toISOString(),
      details: {
        response: formatCilCommandResponse(command),
        source: "cil.gateway.command.received",
      },
    });
    return { publications: [publication], dashboard: controlPlane.getDashboard() };
  }

  if (command.type === "CIL_INCIDENT" && command.reason) {
    const incidentInput: AiIncidentInput = {
      correlationId: command.correlationId ?? `cil-${Date.now()}`,
      reason: command.reason,
      workerId: command.worker,
      taskId: command.task,
      message: formatCilCommandResponse(command) ?? operatorFacingSummary("UNKNOWN_CAPACITY_LIMIT"),
      metadata: {
        source: "cil.gateway.command.received",
        commandType: command.type,
      },
    };
    const incidentResult = await incidentCoordinator.handleIncident(incidentInput);
    const opsPublications = await controlPlane.recordIncident(incidentInput);
    return {
      publications: [...incidentResult.publications, ...opsPublications],
      dashboard: controlPlane.getDashboard(),
    };
  }

  const publication = await publishAndRemember(options.publish, AI_OPS_PUBLICATIONS.auditEvent, {
    eventType: "cil_command_acknowledged",
    actor: "oc",
    timestamp: (options.now?.() ?? new Date()).toISOString(),
    details: {
      commandType: command.type,
      requiresHumanDecision: command.requiresHumanDecision,
    },
  });
  return { publications: [publication], dashboard: controlPlane.getDashboard() };
}

function extractCilCommand(payload: Record<string, unknown>): CilParsedCommand | null {
  if (typeof payload.type === "string") {
    return {
      type: payload.type as CilParsedCommand["type"],
      correlationId: typeof payload.correlationId === "string" ? payload.correlationId : undefined,
      worker: typeof payload.worker === "string" ? payload.worker : undefined,
      reason:
        typeof payload.reason === "string"
          ? (payload.reason as CilParsedCommand["reason"])
          : undefined,
      task: typeof payload.task === "string" ? payload.task : undefined,
      source: payload.channel === "bluebubbles" ? "bluebubbles" : "imessage",
      requiresHumanDecision: payload.reason === "CODEX_USAGE_RESET_AVAILABLE",
    };
  }

  const command = payload.command;
  if (!isRecord(command) || typeof command.type !== "string") {
    return null;
  }
  return {
    type: command.type as CilParsedCommand["type"],
    correlationId: typeof command.correlationId === "string" ? command.correlationId : undefined,
    worker: typeof command.worker === "string" ? command.worker : undefined,
    reason:
      typeof command.reason === "string"
        ? (command.reason as CilParsedCommand["reason"])
        : undefined,
    task: typeof command.task === "string" ? command.task : undefined,
    source: command.source === "bluebubbles" ? "bluebubbles" : "imessage",
    requiresHumanDecision: command.requiresHumanDecision === true,
  };
}

async function publishAndRemember(
  publish: PublishFn | undefined,
  subject: string,
  payload: Record<string, unknown>,
): Promise<Publication> {
  await publish?.(subject, payload);
  return { subject, payload };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
