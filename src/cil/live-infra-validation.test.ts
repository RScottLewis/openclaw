import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  FileCheckpointStore,
  MemoryCheckpointStore,
  type CheckpointRecord,
} from "./checkpoint-stores.ts";
import { RedisCheckpointStore, type RedisCommandClient } from "./redis-checkpoint-store.ts";

class FakeRedis implements RedisCommandClient {
  private readonly values = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.values.get(key) ?? null;
  }

  async set(key: string, value: string, options?: Record<string, unknown>): Promise<string | null> {
    if (options?.NX && this.values.has(key)) {
      return null;
    }
    this.values.set(key, value);
    return "OK";
  }

  async del(key: string): Promise<number> {
    const existed = this.values.delete(key);
    return existed ? 1 : 0;
  }

  async incr(key: string): Promise<number> {
    const next = Number(this.values.get(key) ?? 0) + 1;
    this.values.set(key, String(next));
    return next;
  }

  async eval(_script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown> {
    const [key] = options.keys;
    const [owner] = options.arguments;
    if (this.values.get(key) !== owner) {
      return 0;
    }
    if (_script.includes("DEL")) {
      this.values.delete(key);
    }
    return 1;
  }

  async inject(key: string, value: string): Promise<void> {
    this.values.set(key, value);
  }
}

function checkpoint(overrides: Partial<CheckpointRecord> = {}): CheckpointRecord {
  return {
    taskId: "task-1",
    workerId: "worker-a",
    state: "resuming",
    fencingToken: 1,
    updatedAt: "2026-06-19T17:24:00.000Z",
    payload: { step: "resume" },
    ...overrides,
  };
}

describe("live CIL infrastructure validation primitives", () => {
  it("MemoryCheckpointStore detects corrupt checkpoints and quarantines them", async () => {
    const store = new MemoryCheckpointStore();
    await store.injectRaw("task-corrupt", "{not-json");

    const result = await store.read("task-corrupt");

    expect(result.status).toBe("corrupt");
    if (result.status === "corrupt") {
      expect(result.quarantineRef).toMatch("memory://checkpoint-quarantine/task-corrupt/");
      expect(store.getQuarantined(result.quarantineRef)).toContain("not-json");
    }
    expect(await store.read("task-corrupt")).toEqual({ status: "missing" });
  });

  it("FileCheckpointStore preserves valid checkpoints and quarantines corrupt files", async () => {
    const root = await mkdtemp(join(tmpdir(), "cil-checkpoint-"));
    const store = new FileCheckpointStore(root);
    await store.write(checkpoint({ taskId: "task-file" }));

    expect(await store.read("task-file")).toMatchObject({
      status: "found",
      checkpoint: expect.objectContaining({ taskId: "task-file" }),
    });

    const corruptPath = join(root, "checkpoints", "task-bad.json");
    await writeFile(corruptPath, "{bad", "utf8");
    const corrupt = await store.read("task-bad");

    expect(corrupt.status).toBe("corrupt");
    if (corrupt.status === "corrupt") {
      expect(await readFile(corrupt.quarantineRef, "utf8")).toBe("{bad");
    }
  });

  it("RedisCheckpointStore prevents duplicate resume with lease ownership", async () => {
    const redis = new FakeRedis();
    const store = new RedisCheckpointStore({
      client: redis,
      now: () => new Date("2026-06-19T17:24:00.000Z"),
    });

    const first = await store.preventDuplicateResume("task-lease", "worker-a");
    const second = await store.preventDuplicateResume("task-lease", "worker-b");

    expect(first).toMatchObject({
      acquired: true,
      lease: { taskId: "task-lease", ownerId: "worker-a", fencingToken: 1 },
    });
    expect(second).toEqual({ acquired: false, ownerId: "worker-a" });
  });

  it("RedisCheckpointStore enforces fencing tokens on checkpoint writes", async () => {
    const redis = new FakeRedis();
    const store = new RedisCheckpointStore({ client: redis });
    const lease = await store.acquireResumeLease("task-fence", "worker-a");
    expect(lease.acquired).toBe(true);
    if (!lease.acquired) {
      throw new Error("expected lease");
    }

    await store.write(
      checkpoint({
        taskId: "task-fence",
        workerId: "worker-a",
        fencingToken: lease.lease.fencingToken,
      }),
    );
    await expect(
      store.write(
        checkpoint({
          taskId: "task-fence",
          workerId: "worker-b",
          fencingToken: lease.lease.fencingToken,
        }),
      ),
    ).rejects.toThrow("lease is owned by worker-a");

    await store.releaseLease("task-fence", "worker-a");
    const newer = await store.acquireResumeLease("task-fence", "worker-b");
    expect(newer).toMatchObject({ acquired: true, lease: { fencingToken: 2 } });
    await expect(
      store.write(checkpoint({ taskId: "task-fence", workerId: "worker-b", fencingToken: 1 })),
    ).rejects.toThrow("stale fencing token");
  });

  it("RedisCheckpointStore quarantines corrupt Redis checkpoint payloads", async () => {
    const redis = new FakeRedis();
    const store = new RedisCheckpointStore({
      client: redis,
      keyPrefix: "test",
      now: () => new Date(1),
    });
    await redis.inject("test:checkpoint:task-corrupt", "not-json");

    const result = await store.read("task-corrupt");

    expect(result.status).toBe("corrupt");
    if (result.status === "corrupt") {
      expect(result.quarantineRef).toBe("test:checkpoint-quarantine:task-corrupt:1");
      expect(await redis.get(result.quarantineRef)).toContain("not-json");
    }
    expect(await redis.get("test:checkpoint:task-corrupt")).toBeNull();
  });
});
