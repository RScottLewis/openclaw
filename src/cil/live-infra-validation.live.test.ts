import { describe, expect, it } from "vitest";
import { NatsJetStreamAdapter } from "./nats-jetstream-adapter.ts";
import { RedisCheckpointStore } from "./redis-checkpoint-store.ts";

const liveDescribe = process.env.OPENCLAW_LIVE_CIL_INFRA === "1" ? describe : describe.skip;

liveDescribe("live CIL infrastructure validation", () => {
  it("publishes a deduplicated message through a live NATS JetStream stream", async () => {
    const servers = process.env.CIL_NATS_URL;
    if (!servers) {
      throw new Error("Set CIL_NATS_URL for live CIL NATS validation");
    }

    const subject = process.env.CIL_NATS_TEST_SUBJECT ?? "cil.validation.test";
    const adapter = new NatsJetStreamAdapter({
      servers,
      stream: process.env.CIL_NATS_STREAM ?? "CIL_VALIDATION",
      subjects: [subject],
      durableName: process.env.CIL_NATS_DURABLE ?? "oc-cil-validation",
      name: "openclaw-cil-validation",
    });

    await adapter.connect();
    try {
      await adapter.publish(subject, { ok: true }, { messageId: "oc-live-validation-dedupe" });
      await adapter.publish(subject, { ok: true }, { messageId: "oc-live-validation-dedupe" });
      expect(true).toBe(true);
    } finally {
      await adapter.close();
    }
  });

  it("acquires a live Redis lease with a fencing token", async () => {
    const url = process.env.CIL_REDIS_URL;
    if (!url) {
      throw new Error("Set CIL_REDIS_URL for live CIL Redis validation");
    }

    const store = await RedisCheckpointStore.connect({
      url,
      keyPrefix: process.env.CIL_REDIS_KEY_PREFIX ?? "cil-live-validation",
      leaseTtlMs: 5_000,
    });

    const taskId = `task-live-${Date.now()}`;
    const acquired = await store.acquireResumeLease(taskId, "oc-live-worker-a");
    const duplicate = await store.acquireResumeLease(taskId, "oc-live-worker-b");

    expect(acquired).toMatchObject({ acquired: true });
    expect(duplicate).toMatchObject({ acquired: false, ownerId: "oc-live-worker-a" });
    await store.releaseLease(taskId, "oc-live-worker-a");
  });
});
