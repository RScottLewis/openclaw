import { createHash } from "node:crypto";
import {
  IMESSAGE_DIRECT_MESSAGE_SUBJECTS,
  IMESSAGE_DIRECT_SESSION_KEY,
} from "./cil-message-ingress-monitor.ts";

export const CIL_IMESSAGE_OUTBOUND_ENABLED = "CIL_IMESSAGE_OUTBOUND_ENABLED" as const;
export const ALLOWED_IMESSAGE_DIRECT_RECIPIENT = "+16315228615" as const;
export const IMESSAGE_DIRECT_OUTBOUND_TYPE = "IMESSAGE_DIRECT_MESSAGE_SEND" as const;
export const MAIN_OPERATOR_SESSION_KEY = "agent:main:main" as const;
export const IMESSAGE_OPERATOR_NOTIFICATION_REASON = "operator-notification" as const;

export type ImessageDirectOutboundPayload = {
  type: typeof IMESSAGE_DIRECT_OUTBOUND_TYPE;
  source: "openclaw-gateway";
  session: typeof IMESSAGE_DIRECT_SESSION_KEY;
  recipient: typeof ALLOWED_IMESSAGE_DIRECT_RECIPIENT;
  text: string;
  bodyHash: string;
  createdAt: string;
  correlationId?: string;
  replyToMessageId?: string;
  reason?: typeof IMESSAGE_OPERATOR_NOTIFICATION_REASON;
  sourceSession?: typeof MAIN_OPERATOR_SESSION_KEY;
};

export type ImessageDirectOutboundValidation =
  | { ok: true; payload: ImessageDirectOutboundPayload; dedupeKey: string }
  | { ok: false; reason: string };

export function isImessageDirectOutboundEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env[CIL_IMESSAGE_OUTBOUND_ENABLED] === "1" || env[CIL_IMESSAGE_OUTBOUND_ENABLED] === "true"
  );
}

export function createImessageDirectOutboundPayload(params: {
  text: string;
  correlationId?: string;
  createdAt?: string;
  recipient?: string;
  replyToMessageId?: string;
  session?: string;
}): ImessageDirectOutboundPayload | null {
  const text = params.text.trim();
  if (!text) {
    return null;
  }
  if ((params.session ?? IMESSAGE_DIRECT_SESSION_KEY) !== IMESSAGE_DIRECT_SESSION_KEY) {
    return null;
  }
  if (
    (params.recipient ?? ALLOWED_IMESSAGE_DIRECT_RECIPIENT) !== ALLOWED_IMESSAGE_DIRECT_RECIPIENT
  ) {
    return null;
  }
  return {
    type: IMESSAGE_DIRECT_OUTBOUND_TYPE,
    source: "openclaw-gateway",
    session: IMESSAGE_DIRECT_SESSION_KEY,
    recipient: ALLOWED_IMESSAGE_DIRECT_RECIPIENT,
    text,
    bodyHash: hashImessageDirectOutboundText(text),
    createdAt: params.createdAt ?? new Date().toISOString(),
    ...(params.correlationId ? { correlationId: params.correlationId } : {}),
    ...(params.replyToMessageId ? { replyToMessageId: params.replyToMessageId } : {}),
  };
}

export function createMainOperatorNotificationOutboundPayload(params: {
  text: string;
  correlationId: string;
  createdAt?: string;
}): ImessageDirectOutboundPayload | null {
  const payload = createImessageDirectOutboundPayload({
    text: params.text,
    correlationId: params.correlationId,
    createdAt: params.createdAt,
  });
  if (!payload) {
    return null;
  }
  return {
    ...payload,
    reason: IMESSAGE_OPERATOR_NOTIFICATION_REASON,
    sourceSession: MAIN_OPERATOR_SESSION_KEY,
  };
}

export function validateImessageDirectOutboundPayload(
  payload: Record<string, unknown>,
): ImessageDirectOutboundValidation {
  const type = stringField(payload.type);
  const source = stringField(payload.source);
  const session = stringField(payload.session);
  const recipient = stringField(payload.recipient);
  const text = stringField(payload.text)?.trim();
  const bodyHash = stringField(payload.bodyHash);
  const createdAt = stringField(payload.createdAt);
  const reason = stringField(payload.reason);
  const sourceSession = stringField(payload.sourceSession);
  if (type !== IMESSAGE_DIRECT_OUTBOUND_TYPE) {
    return { ok: false, reason: "type-not-allowed" };
  }
  if (source !== "openclaw-gateway") {
    return { ok: false, reason: "source-not-allowed" };
  }
  if (session !== IMESSAGE_DIRECT_SESSION_KEY) {
    return { ok: false, reason: "session-not-allowed" };
  }
  if (recipient !== ALLOWED_IMESSAGE_DIRECT_RECIPIENT) {
    return { ok: false, reason: "recipient-not-allowed" };
  }
  if (!text) {
    return { ok: false, reason: "empty-text" };
  }
  if (!bodyHash || bodyHash !== hashImessageDirectOutboundText(text)) {
    return { ok: false, reason: "body-hash-mismatch" };
  }
  if (!createdAt || Number.isNaN(Date.parse(createdAt))) {
    return { ok: false, reason: "created-at-invalid" };
  }
  if (reason !== undefined && reason !== IMESSAGE_OPERATOR_NOTIFICATION_REASON) {
    return { ok: false, reason: "reason-not-allowed" };
  }
  if (sourceSession !== undefined && sourceSession !== MAIN_OPERATOR_SESSION_KEY) {
    return { ok: false, reason: "source-session-not-allowed" };
  }
  const validated: ImessageDirectOutboundPayload = {
    type: IMESSAGE_DIRECT_OUTBOUND_TYPE,
    source: "openclaw-gateway",
    session: IMESSAGE_DIRECT_SESSION_KEY,
    recipient: ALLOWED_IMESSAGE_DIRECT_RECIPIENT,
    text,
    bodyHash,
    createdAt,
    ...(stringField(payload.correlationId)
      ? { correlationId: stringField(payload.correlationId) }
      : {}),
    ...(stringField(payload.replyToMessageId)
      ? { replyToMessageId: stringField(payload.replyToMessageId) }
      : {}),
    ...(reason ? { reason: IMESSAGE_OPERATOR_NOTIFICATION_REASON } : {}),
    ...(sourceSession ? { sourceSession: MAIN_OPERATOR_SESSION_KEY } : {}),
  };
  return {
    ok: true,
    payload: validated,
    dedupeKey: createImessageDirectOutboundDedupeKey(validated),
  };
}

export function createImessageDirectOutboundDedupeKey(
  payload: Pick<
    ImessageDirectOutboundPayload,
    "bodyHash" | "correlationId" | "recipient" | "replyToMessageId" | "session"
  >,
): string {
  return [
    IMESSAGE_DIRECT_MESSAGE_SUBJECTS.send,
    payload.session,
    payload.recipient,
    payload.replyToMessageId ?? payload.correlationId ?? "no-reply-id",
    payload.bodyHash,
  ].join(":");
}

export function hashImessageDirectOutboundText(text: string): string {
  return createHash("sha256").update(text.trim()).digest("hex");
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
