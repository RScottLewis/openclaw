import { IMESSAGE_DIRECT_MESSAGE_SUBJECTS } from "./cil-message-ingress-monitor.ts";
import {
  createImessageDirectOutboundDedupeKey,
  createMainOperatorNotificationOutboundPayload,
  isImessageDirectOutboundEnabled,
  type ImessageDirectOutboundPayload,
} from "./imessage-direct-outbound.ts";

export const MAIN_SESSION_IMESSAGE_NOTIFICATION_PREFIXES = [
  "[OC-READY]",
  "[OC-USAGE-WARN]",
  "[EMAIL-SEARCH-RESULT]",
  "[EMAIL-SEARCH-ERROR]",
] as const;

export type MainSessionOperatorNotificationResult =
  | "disabled"
  | "not-eligible"
  | "published"
  | "deduped"
  | "skipped";

const defaultSentNotifications = new Set<string>();

export function isMainSessionOperatorNotificationText(text: string): boolean {
  const trimmed = text.trim();
  return MAIN_SESSION_IMESSAGE_NOTIFICATION_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

export async function publishMainSessionOperatorNotification(params: {
  text: string;
  correlationId: string;
  env?: NodeJS.ProcessEnv;
  publishOutbound?: (subject: string, payload: ImessageDirectOutboundPayload) => Promise<void>;
  sentOutbound?: Set<string>;
}): Promise<MainSessionOperatorNotificationResult> {
  const env = params.env ?? process.env;
  if (!isImessageDirectOutboundEnabled(env)) {
    return "disabled";
  }
  if (!isMainSessionOperatorNotificationText(params.text)) {
    return "not-eligible";
  }
  if (!params.publishOutbound) {
    return "skipped";
  }
  const payload = createMainOperatorNotificationOutboundPayload({
    text: params.text,
    correlationId: params.correlationId,
  });
  if (!payload) {
    return "skipped";
  }
  const dedupeKey = createImessageDirectOutboundDedupeKey(payload);
  const sent = params.sentOutbound ?? defaultSentNotifications;
  if (sent.has(dedupeKey)) {
    return "deduped";
  }
  sent.add(dedupeKey);
  await params.publishOutbound(IMESSAGE_DIRECT_MESSAGE_SUBJECTS.send, payload);
  return "published";
}
