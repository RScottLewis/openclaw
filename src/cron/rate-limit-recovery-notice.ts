import {
  CIL_IMESSAGE_OUTBOUND_ENABLED,
  ALLOWED_IMESSAGE_DIRECT_RECIPIENT,
  isImessageDirectOutboundEnabled,
  type ImessageDirectOutboundPayload,
} from "../cil/imessage-direct-outbound.js";
import { publishMainSessionOperatorNotification } from "../cil/imessage-operator-notification.js";
import type { CronServiceContract } from "./service-contract.js";
import type { CronJob, CronJobCreate } from "./types.js";

export const RATE_LIMIT_RECOVERY_JOB_NAME = "oc.recovery.notify.once" as const;
export const RATE_LIMIT_RECOVERY_SOURCE = "oc-rate-limit-detector" as const;
export const RATE_LIMIT_RECOVERY_READY_TEXT =
  "[OC-READY] Rate limit cooldown expired. You can try communicating with OC again." as const;
export const RATE_LIMIT_RECOVERY_SESSION_KEY = "agent:main:main" as const;
export const RATE_LIMIT_RECOVERY_DEFAULT_SHORTLY_MINUTES = 5;

export type ControlPlaneCooldownNotice = {
  type: "CONTROL_PLANE_COOLDOWN";
  cooldownMinutes: number;
  readyAt: string;
  source: typeof RATE_LIMIT_RECOVERY_SOURCE;
  requiresHumanDecision: false;
};

export type RateLimitRecoveryJobMetadata = {
  type: "CONTROL_PLANE_COOLDOWN";
  correlationId: string;
  readyAt: string;
  cooldownMinutes: number;
  notifySession: typeof RATE_LIMIT_RECOVERY_SESSION_KEY;
  notifyPhone: typeof ALLOWED_IMESSAGE_DIRECT_RECIPIENT;
  deleteAfterRun: true;
  visibleInDashboard: true;
};

export type ScheduleRateLimitRecoveryNoticeResult =
  | { status: "created"; job: CronJob; notice: ControlPlaneCooldownNotice }
  | { status: "duplicate"; job: CronJob; notice: ControlPlaneCooldownNotice }
  | { status: "ignored"; reason: string };

const READY_IN_MINUTES_RE = /\bready\s+in\s+~?\s*(\d{1,5})\s*(?:m|min|mins|minute|minutes)\b/i;
const RATE_LIMIT_HINT_RE =
  /\b(rate[-\s]?limited|rate\s+limit|cooldown|try\s+again\s+shortly|ready\s+in\s+~?\s*\d{1,5}\s*(?:m|min|mins|minute|minutes))\b/i;

export function parseControlPlaneCooldownMessage(
  message: string,
  nowMs = Date.now(),
): ControlPlaneCooldownNotice | null {
  const text = message.trim();
  if (!text || !RATE_LIMIT_HINT_RE.test(text)) {
    return null;
  }
  const readyIn = READY_IN_MINUTES_RE.exec(text);
  const cooldownMinutes = readyIn ? Number.parseInt(readyIn[1] ?? "", 10) : undefined;
  if (cooldownMinutes !== undefined && Number.isFinite(cooldownMinutes) && cooldownMinutes > 0) {
    return createControlPlaneCooldownNotice({ cooldownMinutes, nowMs });
  }
  if (/\btry\s+again\s+shortly\b/i.test(text)) {
    return createControlPlaneCooldownNotice({
      cooldownMinutes: RATE_LIMIT_RECOVERY_DEFAULT_SHORTLY_MINUTES,
      nowMs,
    });
  }
  return null;
}

export function createControlPlaneCooldownNotice(params: {
  cooldownMinutes: number;
  nowMs?: number;
  readyAtMs?: number;
}): ControlPlaneCooldownNotice {
  const nowMs = params.nowMs ?? Date.now();
  const cooldownMinutes = Math.max(1, Math.ceil(params.cooldownMinutes));
  const readyAtMs = params.readyAtMs ?? nowMs + cooldownMinutes * 60_000;
  return {
    type: "CONTROL_PLANE_COOLDOWN",
    cooldownMinutes,
    readyAt: new Date(readyAtMs).toISOString(),
    source: RATE_LIMIT_RECOVERY_SOURCE,
    requiresHumanDecision: false,
  };
}

export function createControlPlaneCooldownNoticeFromReadyAt(params: {
  readyAtMs: number;
  nowMs?: number;
}): ControlPlaneCooldownNotice | null {
  const nowMs = params.nowMs ?? Date.now();
  if (!Number.isFinite(params.readyAtMs) || params.readyAtMs <= nowMs) {
    return null;
  }
  return createControlPlaneCooldownNotice({
    cooldownMinutes: Math.ceil((params.readyAtMs - nowMs) / 60_000),
    readyAtMs: params.readyAtMs,
    nowMs,
  });
}

export function createRateLimitRecoveryJobMetadata(params: {
  notice: ControlPlaneCooldownNotice;
  correlationId?: string;
}): RateLimitRecoveryJobMetadata {
  return {
    type: "CONTROL_PLANE_COOLDOWN",
    correlationId: params.correlationId ?? createCooldownCorrelationId(params.notice),
    readyAt: params.notice.readyAt,
    cooldownMinutes: params.notice.cooldownMinutes,
    notifySession: RATE_LIMIT_RECOVERY_SESSION_KEY,
    notifyPhone: ALLOWED_IMESSAGE_DIRECT_RECIPIENT,
    deleteAfterRun: true,
    visibleInDashboard: true,
  };
}

export function createRateLimitRecoveryCronJob(params: {
  notice: ControlPlaneCooldownNotice;
  correlationId?: string;
}): CronJobCreate {
  const metadata = createRateLimitRecoveryJobMetadata(params);
  return {
    name: RATE_LIMIT_RECOVERY_JOB_NAME,
    description: formatRecoveryNoticeDescription(metadata),
    enabled: true,
    deleteAfterRun: true,
    schedule: { kind: "at", at: params.notice.readyAt },
    sessionTarget: "main",
    wakeMode: "now",
    payload: { kind: "systemEvent", text: RATE_LIMIT_RECOVERY_READY_TEXT },
    sessionKey: RATE_LIMIT_RECOVERY_SESSION_KEY,
  };
}

export async function scheduleRateLimitRecoveryNotice(params: {
  cron: Pick<CronServiceContract, "add" | "list">;
  notice: ControlPlaneCooldownNotice | null;
  correlationId?: string;
}): Promise<ScheduleRateLimitRecoveryNoticeResult> {
  if (!params.notice) {
    return { status: "ignored", reason: "no-cooldown" };
  }
  const jobCreate = createRateLimitRecoveryCronJob({
    notice: params.notice,
    correlationId: params.correlationId,
  });
  const metadata = createRateLimitRecoveryJobMetadata({
    notice: params.notice,
    correlationId: params.correlationId,
  });
  const existing = await findExistingRecoveryNotice(params.cron, metadata);
  if (existing) {
    return { status: "duplicate", job: existing, notice: params.notice };
  }
  const job = await params.cron.add(jobCreate);
  return { status: "created", job, notice: params.notice };
}

export function isRateLimitRecoveryJob(job: Pick<CronJob, "name" | "description">): boolean {
  return job.name === RATE_LIMIT_RECOVERY_JOB_NAME || parseRecoveryNoticeMetadata(job) !== null;
}

export function parseRecoveryNoticeMetadata(
  job: Pick<CronJob, "description">,
): RateLimitRecoveryJobMetadata | null {
  const description = job.description?.trim();
  if (!description?.startsWith("Scheduled Recovery Notice: ")) {
    return null;
  }
  try {
    const parsed = JSON.parse(description.slice("Scheduled Recovery Notice: ".length)) as unknown;
    if (!parsed || typeof parsed !== "object") {
      return null;
    }
    const candidate = parsed as Partial<RateLimitRecoveryJobMetadata>;
    if (
      candidate.type !== "CONTROL_PLANE_COOLDOWN" ||
      typeof candidate.correlationId !== "string" ||
      typeof candidate.readyAt !== "string" ||
      typeof candidate.cooldownMinutes !== "number" ||
      candidate.notifySession !== RATE_LIMIT_RECOVERY_SESSION_KEY ||
      candidate.notifyPhone !== ALLOWED_IMESSAGE_DIRECT_RECIPIENT ||
      candidate.deleteAfterRun !== true ||
      candidate.visibleInDashboard !== true
    ) {
      return null;
    }
    return candidate as RateLimitRecoveryJobMetadata;
  } catch {
    return null;
  }
}

export async function publishRateLimitRecoveryImessageNotification(params: {
  env?: NodeJS.ProcessEnv;
  publishOutbound?: (subject: string, payload: ImessageDirectOutboundPayload) => Promise<void>;
  sentOutbound?: Set<string>;
  text?: string;
  correlationId?: string;
}): Promise<"disabled" | "published" | "deduped" | "skipped"> {
  const env = params.env ?? process.env;
  if (!isImessageDirectOutboundEnabled(env)) {
    return "disabled";
  }
  const result = await publishMainSessionOperatorNotification({
    text: params.text ?? RATE_LIMIT_RECOVERY_READY_TEXT,
    correlationId: params.correlationId ?? "oc-recovery-notify-once",
    env,
    publishOutbound: params.publishOutbound,
    sentOutbound: params.sentOutbound ?? defaultSentRecoveryNotifications,
  });
  return result === "not-eligible" ? "skipped" : result;
}

function createCooldownCorrelationId(notice: ControlPlaneCooldownNotice): string {
  return `control-plane-cooldown:${notice.readyAt}`;
}

function formatRecoveryNoticeDescription(metadata: RateLimitRecoveryJobMetadata): string {
  return `Scheduled Recovery Notice: ${JSON.stringify(metadata)}`;
}

async function findExistingRecoveryNotice(
  cron: Pick<CronServiceContract, "list">,
  metadata: RateLimitRecoveryJobMetadata,
): Promise<CronJob | null> {
  const jobs = await cron.list({ includeDisabled: true });
  return (
    jobs.find((job) => {
      if (!isRateLimitRecoveryJob(job)) {
        return false;
      }
      const existing = parseRecoveryNoticeMetadata(job);
      if (!existing) {
        return false;
      }
      if (existing.correlationId === metadata.correlationId) {
        return true;
      }
      return existing.readyAt === metadata.readyAt && job.enabled !== false;
    }) ?? null
  );
}

const defaultSentRecoveryNotifications = new Set<string>();
