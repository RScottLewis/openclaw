import { createHash } from "node:crypto";
import { AI_INCIDENT_REASONS, type AiIncidentReason } from "./ai-incident-coordinator.ts";

export const CIL_MESSAGE_INGRESS_MONITOR_NAME = "CilMessageIngressMonitor" as const;

export const CIL_GATEWAY_COMMAND_SUBJECTS = {
  received: "cil.gateway.command.received",
  health: "cil.gateway.command.monitor.health",
  rejected: "cil.gateway.command.rejected",
} as const;

export const IMESSAGE_DIRECT_MESSAGE_SUBJECTS = {
  received: "imessage.direct.message.received",
  send: "imessage.direct.message.send",
} as const;

export const IMESSAGE_DIRECT_SESSION_KEY =
  "agent:main:imessage:default:direct:+16315228615" as const;

export const CIL_MESSAGE_INGRESS_DEFAULTS = {
  mode: "test-only",
  pollIntervalMs: 15_000,
  lookbackMs: 10 * 60 * 1000,
  allowedSenders: ["+16315228615"],
  allowedCommands: ["[CIL-PING]", "[CIL-INCIDENT]", "[CIL-RESET]", "[CIL-RECOVERED]"],
} as const;

export type CilMessageIngressSource = "imessage" | "bluebubbles";
export type CilCommandType = "CIL_PING" | "CIL_INCIDENT" | "CIL_RESET" | "CIL_RECOVERED";
export type CilRejectedReason =
  | "outside-lookback"
  | "sender-not-allowed"
  | "group-not-allowed"
  | "missing-cil-prefix"
  | "command-not-allowed"
  | "parse-failed"
  | "outbound-echo"
  | "duplicate";

export type CilIngressMessage = {
  channel: CilMessageIngressSource;
  messageId: string;
  sender: string;
  timestamp: string;
  body: string;
  isGroup?: boolean;
};

export type CilParsedCommand = {
  type: CilCommandType;
  correlationId?: string;
  worker?: string;
  reason?: AiIncidentReason;
  task?: string;
  source: CilMessageIngressSource;
  requiresHumanDecision: boolean;
};

export type CilMonitorPublication = {
  subject: string;
  payload: Record<string, unknown>;
};

export type CilMessageReader = (since: Date) => Promise<CilIngressMessage[]> | CilIngressMessage[];
export type CilMonitorPublishFn = (
  subject: string,
  payload: Record<string, unknown>,
) => void | Promise<void>;

export type CilMessageIngressMonitorOptions = {
  reader: CilMessageReader;
  publish: CilMonitorPublishFn;
  now?: () => Date;
  mode?: "test-only";
  pollIntervalMs?: number;
  lookbackMs?: number;
  allowedSenders?: readonly string[];
  allowedCommands?: readonly string[];
  normalMessages?: {
    enabled?: boolean;
    ignoredBodyHashes?: ReadonlySet<string>;
    receivedSubject?: string;
    sessionKey?: string;
  };
};

export type CilMonitorPollResult = {
  accepted: number;
  rejected: number;
  rejections: Array<{
    reason: CilRejectedReason;
    messageId: string;
    sender: string;
    timestamp: string;
    channel: CilMessageIngressSource;
    bodyHash: string;
  }>;
  publications: CilMonitorPublication[];
};

export class CilMessageIngressMonitor {
  readonly name = CIL_MESSAGE_INGRESS_MONITOR_NAME;
  readonly mode: "test-only";
  readonly pollIntervalMs: number;
  readonly lookbackMs: number;
  private readonly reader: CilMessageReader;
  private readonly publish: CilMonitorPublishFn;
  private readonly now: () => Date;
  private readonly allowedSenders: Set<string>;
  private readonly allowedCommands: Set<string>;
  private readonly normalMessagesEnabled: boolean;
  private readonly normalMessageIgnoredBodyHashes?: ReadonlySet<string>;
  private readonly normalMessageReceivedSubject: string;
  private readonly normalMessageSessionKey: string;
  private readonly seen = new Set<string>();
  private readonly seenRejected = new Set<string>();

  constructor(options: CilMessageIngressMonitorOptions) {
    this.reader = options.reader;
    this.publish = options.publish;
    this.now = options.now ?? (() => new Date());
    this.mode = options.mode ?? "test-only";
    this.pollIntervalMs = options.pollIntervalMs ?? CIL_MESSAGE_INGRESS_DEFAULTS.pollIntervalMs;
    this.lookbackMs = options.lookbackMs ?? CIL_MESSAGE_INGRESS_DEFAULTS.lookbackMs;
    this.allowedSenders = new Set(
      (options.allowedSenders ?? CIL_MESSAGE_INGRESS_DEFAULTS.allowedSenders).map(normalizeSender),
    );
    this.allowedCommands = new Set(
      (options.allowedCommands ?? CIL_MESSAGE_INGRESS_DEFAULTS.allowedCommands).map((item) =>
        item.toUpperCase(),
      ),
    );
    this.normalMessagesEnabled = options.normalMessages?.enabled === true;
    this.normalMessageIgnoredBodyHashes = options.normalMessages?.ignoredBodyHashes;
    this.normalMessageReceivedSubject =
      options.normalMessages?.receivedSubject ?? IMESSAGE_DIRECT_MESSAGE_SUBJECTS.received;
    this.normalMessageSessionKey =
      options.normalMessages?.sessionKey ?? IMESSAGE_DIRECT_SESSION_KEY;
  }

  async pollOnce(): Promise<CilMonitorPollResult> {
    const publications: CilMonitorPublication[] = [];
    const now = this.now();
    const since = new Date(now.getTime() - this.lookbackMs);
    const messages = await this.reader(since);
    let accepted = 0;
    let rejected = 0;
    const rejections: CilMonitorPollResult["rejections"] = [];

    for (const message of messages) {
      const decision = this.evaluateMessage(message, now);
      if (decision.ok) {
        accepted += 1;
        if (decision.kind === "cil-command") {
          publications.push(
            await this.publishAndRemember(CIL_GATEWAY_COMMAND_SUBJECTS.received, {
              monitor: this.name,
              mode: this.mode,
              dedupeKey: decision.dedupeKey,
              ...createCilAcceptedEventPayload(decision.command, message, now),
              command: decision.command,
              message: safeMessageMetadata(message),
            }),
          );
        } else {
          publications.push(
            await this.publishAndRemember(this.normalMessageReceivedSubject, {
              monitor: this.name,
              mode: this.mode,
              dedupeKey: decision.dedupeKey,
              ...createImessageDirectMessagePayload(message, {
                receivedAt: now,
                sessionKey: this.normalMessageSessionKey,
              }),
            }),
          );
        }
      } else {
        rejected += 1;
        rejections.push({
          reason: decision.reason,
          ...safeMessageMetadata(message),
        } as CilMonitorPollResult["rejections"][number]);
        if (!this.seenRejected.has(decision.dedupeKey)) {
          this.seenRejected.add(decision.dedupeKey);
          publications.push(
            await this.publishAndRemember(CIL_GATEWAY_COMMAND_SUBJECTS.rejected, {
              monitor: this.name,
              mode: this.mode,
              reason: decision.reason,
              dedupeKey: decision.dedupeKey,
              message: safeMessageMetadata(message),
            }),
          );
        }
      }
    }

    publications.push(
      await this.publishAndRemember(CIL_GATEWAY_COMMAND_SUBJECTS.health, {
        monitor: this.name,
        mode: this.mode,
        status: "ok",
        checkedAt: now.toISOString(),
        lookbackMs: this.lookbackMs,
        pollIntervalMs: this.pollIntervalMs,
        accepted,
        rejected,
      }),
    );

    return { accepted, rejected, rejections, publications };
  }

  evaluateMessage(
    message: CilIngressMessage,
    now: Date = this.now(),
  ):
    | { ok: true; kind: "cil-command"; command: CilParsedCommand; dedupeKey: string }
    | { ok: true; kind: "normal-message"; dedupeKey: string }
    | { ok: false; reason: CilRejectedReason; dedupeKey: string } {
    const dedupeKey = createCilIngressDedupeKey(message);
    if (new Date(message.timestamp).getTime() < now.getTime() - this.lookbackMs) {
      return { ok: false, reason: "outside-lookback", dedupeKey: `outside-lookback:${dedupeKey}` };
    }
    if (!this.allowedSenders.has(normalizeSender(message.sender))) {
      return {
        ok: false,
        reason: "sender-not-allowed",
        dedupeKey: `sender-not-allowed:${dedupeKey}`,
      };
    }
    if (message.isGroup === true) {
      return {
        ok: false,
        reason: "group-not-allowed",
        dedupeKey: `group-not-allowed:${dedupeKey}`,
      };
    }
    const normalizedBody = normalizeBody(message.body);
    const bodyHash = hashNormalizedBody(normalizedBody);
    if (this.normalMessageIgnoredBodyHashes?.has(bodyHash)) {
      return { ok: false, reason: "outbound-echo", dedupeKey: `outbound-echo:${dedupeKey}` };
    }
    if (!normalizedBody.toUpperCase().startsWith("[CIL-")) {
      if (this.normalMessagesEnabled) {
        if (this.seen.has(dedupeKey)) {
          return { ok: false, reason: "duplicate", dedupeKey: `duplicate:${dedupeKey}` };
        }
        this.seen.add(dedupeKey);
        return { ok: true, kind: "normal-message", dedupeKey };
      }
      return {
        ok: false,
        reason: "missing-cil-prefix",
        dedupeKey: `missing-cil-prefix:${dedupeKey}`,
      };
    }
    const commandPrefix = normalizedBody.split(/\s+/, 1)[0]?.toUpperCase();
    if (!commandPrefix || !this.allowedCommands.has(commandPrefix)) {
      return {
        ok: false,
        reason: "command-not-allowed",
        dedupeKey: `command-not-allowed:${dedupeKey}`,
      };
    }
    const command = parseCilCommand(message.body, message.channel);
    if (!command) {
      return { ok: false, reason: "parse-failed", dedupeKey: `parse-failed:${dedupeKey}` };
    }
    if (this.seen.has(dedupeKey)) {
      return { ok: false, reason: "duplicate", dedupeKey: `duplicate:${dedupeKey}` };
    }
    this.seen.add(dedupeKey);
    return { ok: true, kind: "cil-command", command, dedupeKey };
  }

  private async publishAndRemember(
    subject: string,
    payload: Record<string, unknown>,
  ): Promise<CilMonitorPublication> {
    await this.publish(subject, payload);
    return { subject, payload };
  }
}

export function parseCilCommand(
  rawBody: string,
  source: CilMessageIngressSource,
): CilParsedCommand | null {
  const body = normalizeBody(rawBody);
  const prefixMatch = body.match(/^\[[^\]\s]+\]/);
  const command = prefixMatch?.[0].toUpperCase() ?? "";
  const fields = parseKeyValueFields(body.slice(prefixMatch?.[0].length ?? 0));

  if (command === "[CIL-PING]") {
    return { type: "CIL_PING", source, requiresHumanDecision: false };
  }
  if (command === "[CIL-RESET]") {
    return {
      type: "CIL_RESET",
      correlationId: fields.correlationId,
      worker: fields.worker,
      task: fields.task,
      source,
      requiresHumanDecision: true,
    };
  }
  if (command === "[CIL-RECOVERED]") {
    return {
      type: "CIL_RECOVERED",
      correlationId: fields.correlationId,
      worker: fields.worker,
      task: fields.task,
      source,
      requiresHumanDecision: false,
    };
  }
  if (command === "[CIL-INCIDENT]") {
    const reason = isAiIncidentReason(fields.reason) ? fields.reason : undefined;
    return {
      type: "CIL_INCIDENT",
      correlationId: fields.correlationId,
      worker: fields.worker,
      reason,
      task: fields.task,
      source,
      requiresHumanDecision: reason === "CODEX_USAGE_RESET_AVAILABLE",
    };
  }
  return null;
}

export function formatCilCommandResponse(command: CilParsedCommand): string | null {
  if (command.type === "CIL_PING") {
    return "[CIL-PONG]";
  }
  if (command.type === "CIL_INCIDENT" && command.reason === "CODEX_USAGE_RESET_AVAILABLE") {
    return [
      "[WORKER_CAPACITY_EXHAUSTED]",
      "Codex worker capacity exhausted. Operator action may be required.",
      "",
      `CorrelationId: ${command.correlationId ?? "unknown"}`,
      `Worker: ${command.worker ?? "unknown"}`,
      `Task: ${command.task ?? "unknown"}`,
      "",
      "Choices:",
      "RESET",
      "REDUCE",
      "REROUTE",
      "CANCEL",
    ].join("\n");
  }
  return null;
}

export function createCilIngressDedupeKey(message: CilIngressMessage): string {
  return [
    message.channel,
    message.messageId,
    normalizeSender(message.sender),
    message.timestamp,
    hashNormalizedBody(message.body),
  ].join(":");
}

export function hashNormalizedBody(body: string): string {
  return createHash("sha256").update(normalizeBody(body)).digest("hex");
}

export function createCilAcceptedEventPayload(
  command: CilParsedCommand,
  message: CilIngressMessage,
  receivedAt: Date,
): Record<string, unknown> {
  return {
    type: command.type,
    source: "host-imessage-bridge",
    sender: message.sender,
    channel: message.channel,
    messageId: message.messageId,
    correlationId: command.correlationId,
    worker: command.worker,
    reason: command.reason,
    task: command.task,
    timestamp: message.timestamp,
    bodyHash: hashNormalizedBody(message.body),
    receivedAt: receivedAt.toISOString(),
  };
}

export function createImessageDirectMessagePayload(
  message: CilIngressMessage,
  params: { receivedAt: Date; sessionKey: string },
): Record<string, unknown> {
  return {
    type: "IMESSAGE_DIRECT_MESSAGE",
    source: "host-imessage-bridge",
    sender: message.sender,
    channel: message.channel,
    messageId: message.messageId,
    timestamp: message.timestamp,
    bodyHash: hashNormalizedBody(message.body),
    receivedAt: params.receivedAt.toISOString(),
    sessionKey: params.sessionKey,
    body: normalizeBody(message.body),
  };
}

function parseKeyValueFields(text: string): Record<string, string> {
  const fields: Record<string, string> = {};
  const matches = text.matchAll(
    /(?:^|\s)([A-Za-z][A-Za-z0-9_-]*)=([\s\S]*?)(?=\s+[A-Za-z][A-Za-z0-9_-]*=|$)/g,
  );
  for (const match of matches) {
    fields[match[1]] = match[2].trim();
  }
  return fields;
}

function normalizeBody(body: string): string {
  return body
    .replace(/\r\n/g, "\n")
    .trim()
    .replace(/[ \t]+/g, " ");
}

function normalizeSender(sender: string): string {
  return sender.replace(/[\s().-]/g, "").trim();
}

function isAiIncidentReason(value: string | undefined): value is AiIncidentReason {
  return AI_INCIDENT_REASONS.includes(value as AiIncidentReason);
}

function safeMessageMetadata(message: CilIngressMessage): Record<string, unknown> {
  return {
    channel: message.channel,
    messageId: message.messageId,
    sender: message.sender,
    timestamp: message.timestamp,
    bodyHash: hashNormalizedBody(message.body),
  };
}
