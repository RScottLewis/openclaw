import { describe, expect, it, vi } from "vitest";
import { IMESSAGE_DIRECT_MESSAGE_SUBJECTS } from "../cil/cil-message-ingress-monitor.js";
import { ALLOWED_IMESSAGE_DIRECT_RECIPIENT } from "../cil/imessage-direct-outbound.js";
import {
  RATE_LIMIT_RECOVERY_JOB_NAME,
  RATE_LIMIT_RECOVERY_READY_TEXT,
  RATE_LIMIT_RECOVERY_SESSION_KEY,
  createControlPlaneCooldownNoticeFromReadyAt,
  createRateLimitRecoveryCronJob,
  parseControlPlaneCooldownMessage,
  parseRecoveryNoticeMetadata,
  publishRateLimitRecoveryImessageNotification,
  scheduleRateLimitRecoveryNotice,
} from "./rate-limit-recovery-notice.js";
import {
  createStartedCronServiceWithFinishedBarrier,
  setupCronServiceSuite,
} from "./service.test-harness.js";
import type { CronJob } from "./types.js";

const NOW = Date.parse("2026-06-20T13:00:00.000Z");
const cronHarness = setupCronServiceSuite({
  prefix: "openclaw-rate-limit-recovery-",
  baseTimeIso: "2026-06-20T13:00:00.000Z",
});

function cronJob(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: "job-1",
    name: RATE_LIMIT_RECOVERY_JOB_NAME,
    description: undefined,
    enabled: true,
    deleteAfterRun: true,
    createdAtMs: NOW,
    updatedAtMs: NOW,
    schedule: { kind: "at", at: "2026-06-20T14:50:00.000Z" },
    sessionTarget: "main",
    wakeMode: "now",
    payload: { kind: "systemEvent", text: RATE_LIMIT_RECOVERY_READY_TEXT },
    state: { nextRunAtMs: Date.parse("2026-06-20T14:50:00.000Z") },
    ...overrides,
  };
}

describe("rate-limit recovery notices", () => {
  it("parses ready-in cooldown messages", () => {
    expect(
      parseControlPlaneCooldownMessage(
        "Rate-limited - ready in ~110 min. Please try again shortly.",
        NOW,
      ),
    ).toEqual({
      type: "CONTROL_PLANE_COOLDOWN",
      cooldownMinutes: 110,
      readyAt: "2026-06-20T14:50:00.000Z",
      source: "oc-rate-limit-detector",
      requiresHumanDecision: false,
    });

    expect(parseControlPlaneCooldownMessage("ready in ~7 min", NOW)?.readyAt).toBe(
      "2026-06-20T13:07:00.000Z",
    );
  });

  it("normalizes try-again-shortly to a bounded one-shot cooldown", () => {
    const parsed = parseControlPlaneCooldownMessage("Please try again shortly.", NOW);
    expect(parsed?.cooldownMinutes).toBe(5);
    expect(parsed?.readyAt).toBe("2026-06-20T13:05:00.000Z");
  });

  it("creates a dashboard-visible delete-after-run cron job", () => {
    const notice = parseControlPlaneCooldownMessage("Rate-limited, ready in ~7 min", NOW);
    expect(notice).not.toBeNull();
    const job = createRateLimitRecoveryCronJob({ notice: notice! });
    expect(job).toMatchObject({
      name: RATE_LIMIT_RECOVERY_JOB_NAME,
      enabled: true,
      deleteAfterRun: true,
      schedule: { kind: "at", at: "2026-06-20T13:07:00.000Z" },
      sessionTarget: "main",
      wakeMode: "now",
      payload: { kind: "systemEvent", text: RATE_LIMIT_RECOVERY_READY_TEXT },
      sessionKey: RATE_LIMIT_RECOVERY_SESSION_KEY,
    });
    expect(parseRecoveryNoticeMetadata({ description: job.description })).toMatchObject({
      visibleInDashboard: true,
      deleteAfterRun: true,
      notifyPhone: ALLOWED_IMESSAGE_DIRECT_RECIPIENT,
      notifySession: RATE_LIMIT_RECOVERY_SESSION_KEY,
    });
  });

  it("dedupes jobs for the same cooldown window", async () => {
    const notice = createControlPlaneCooldownNoticeFromReadyAt({
      readyAtMs: NOW + 7 * 60_000,
      nowMs: NOW,
    });
    const existing = cronJob({
      description: createRateLimitRecoveryCronJob({ notice: notice! }).description,
    });
    const add = vi.fn();
    const result = await scheduleRateLimitRecoveryNotice({
      cron: { list: vi.fn(async () => [existing]), add },
      notice,
    });
    expect(result.status).toBe("duplicate");
    expect(add).not.toHaveBeenCalled();
  });

  it("fires once and auto-removes the active dashboard job after completion", async () => {
    const store = await cronHarness.makeStorePath();
    const { cron, enqueueSystemEvent, finished } = createStartedCronServiceWithFinishedBarrier({
      storePath: store.storePath,
      logger: cronHarness.logger,
    });
    await cron.start();
    try {
      const notice = parseControlPlaneCooldownMessage("Rate-limited, ready in ~7 min", NOW);
      const scheduled = await scheduleRateLimitRecoveryNotice({ cron, notice });
      expect(scheduled.status).toBe("created");
      if (scheduled.status !== "created") {
        throw new Error("expected recovery notice job to be created");
      }
      const done = finished.waitForOk(scheduled.job.id);
      await vi.advanceTimersByTimeAsync(7 * 60_000);
      await done;
      expect(enqueueSystemEvent).toHaveBeenCalledWith(RATE_LIMIT_RECOVERY_READY_TEXT, {
        agentId: undefined,
        contextKey: `cron:${scheduled.job.id}`,
        sessionKey: RATE_LIMIT_RECOVERY_SESSION_KEY,
      });
      expect(cronHarness.logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ jobId: scheduled.job.id, jobName: RATE_LIMIT_RECOVERY_JOB_NAME }),
        "cron: recovery notice due",
      );
      expect(cronHarness.logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ jobId: scheduled.job.id, jobName: RATE_LIMIT_RECOVERY_JOB_NAME }),
        "cron: recovery notice fired",
      );
      expect(cronHarness.logger.info).toHaveBeenCalledWith(
        expect.objectContaining({
          jobId: scheduled.job.id,
          jobName: RATE_LIMIT_RECOVERY_JOB_NAME,
          systemEventText: RATE_LIMIT_RECOVERY_READY_TEXT,
          targetSessionKey: RATE_LIMIT_RECOVERY_SESSION_KEY,
        }),
        "cron: recovery notice systemEvent queued",
      );
      expect(cronHarness.logger.info).toHaveBeenCalledWith(
        expect.objectContaining({
          jobId: scheduled.job.id,
          jobName: RATE_LIMIT_RECOVERY_JOB_NAME,
          deleteAfterRun: true,
        }),
        "cron: recovery notice deleteAfterRun completed",
      );
      await expect(cron.list({ includeDisabled: true })).resolves.toEqual([]);
    } finally {
      cron.stop();
      await store.cleanup();
    }
  });

  it("publishes iMessage recovery notices only through the allowlisted outbound payload", async () => {
    const publishOutbound = vi.fn(async () => {});
    const result = await publishRateLimitRecoveryImessageNotification({
      env: { CIL_IMESSAGE_OUTBOUND_ENABLED: "true" },
      publishOutbound,
      sentOutbound: new Set(),
    });
    expect(result).toBe("published");
    expect(publishOutbound).toHaveBeenCalledWith(
      IMESSAGE_DIRECT_MESSAGE_SUBJECTS.send,
      expect.objectContaining({
        recipient: ALLOWED_IMESSAGE_DIRECT_RECIPIENT,
        reason: "operator-notification",
        session: "agent:main:imessage:default:direct:+16315228615",
        sourceSession: "agent:main:main",
        text: RATE_LIMIT_RECOVERY_READY_TEXT,
      }),
    );
  });

  it("dedupes outbound recovery notifications and stays disabled by default", async () => {
    const sentOutbound = new Set<string>();
    const publishOutbound = vi.fn(async () => {});
    expect(
      await publishRateLimitRecoveryImessageNotification({
        env: {},
        publishOutbound,
        sentOutbound,
      }),
    ).toBe("disabled");
    expect(publishOutbound).not.toHaveBeenCalled();

    expect(
      await publishRateLimitRecoveryImessageNotification({
        env: { CIL_IMESSAGE_OUTBOUND_ENABLED: "true" },
        publishOutbound,
        sentOutbound,
      }),
    ).toBe("published");
    expect(
      await publishRateLimitRecoveryImessageNotification({
        env: { CIL_IMESSAGE_OUTBOUND_ENABLED: "true" },
        publishOutbound,
        sentOutbound,
      }),
    ).toBe("deduped");
    expect(publishOutbound).toHaveBeenCalledTimes(1);
  });
});
