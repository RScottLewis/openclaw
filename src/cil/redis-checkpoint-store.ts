import {
  type CheckpointReadResult,
  type CheckpointRecord,
  type CheckpointStore,
} from "./checkpoint-stores.ts";

export type RedisCommandClient = {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options?: Record<string, unknown>): Promise<string | null>;
  del(key: string): Promise<number>;
  incr(key: string): Promise<number>;
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
  connect?(): Promise<void>;
  quit?(): Promise<void>;
};

export type RedisCheckpointStoreOptions = {
  client: RedisCommandClient;
  keyPrefix?: string;
  leaseTtlMs?: number;
  now?: () => Date;
};

export type ResumeLease = {
  taskId: string;
  ownerId: string;
  fencingToken: number;
  expiresAt: string;
};

export type ResumeLeaseResult =
  | { acquired: true; lease: ResumeLease }
  | { acquired: false; ownerId: string | null };

export class RedisCheckpointStore implements CheckpointStore {
  private readonly client: RedisCommandClient;
  private readonly keyPrefix: string;
  private readonly leaseTtlMs: number;
  private readonly now: () => Date;

  constructor(options: RedisCheckpointStoreOptions) {
    this.client = options.client;
    this.keyPrefix = options.keyPrefix ?? "cil";
    this.leaseTtlMs = options.leaseTtlMs ?? 30_000;
    this.now = options.now ?? (() => new Date());
  }

  static async connect(options: {
    url: string;
    keyPrefix?: string;
    leaseTtlMs?: number;
    now?: () => Date;
  }): Promise<RedisCheckpointStore> {
    const importFn = new Function("specifier", "return import(specifier)") as (
      specifier: string,
    ) => Promise<{ createClient: (options: { url: string }) => RedisCommandClient }>;
    const redis = await importFn("redis");
    const client = redis.createClient({ url: options.url });
    await client.connect?.();
    return new RedisCheckpointStore({ ...options, client });
  }

  async read(taskId: string): Promise<CheckpointReadResult> {
    const raw = await this.client.get(this.checkpointKey(taskId));
    if (!raw) {
      return { status: "missing" };
    }
    try {
      const parsed = JSON.parse(raw) as CheckpointRecord;
      validateCheckpoint(taskId, parsed);
      return { status: "found", checkpoint: parsed };
    } catch (error) {
      const quarantineRef = await this.quarantine(taskId, raw, error);
      return { status: "corrupt", quarantineRef, error: String(error) };
    }
  }

  async write(checkpoint: CheckpointRecord): Promise<void> {
    await this.assertLeaseOwner(checkpoint.taskId, checkpoint.workerId, checkpoint.fencingToken);
    await this.client.set(this.checkpointKey(checkpoint.taskId), JSON.stringify(checkpoint));
  }

  async quarantine(taskId: string, raw: string, error: unknown): Promise<string> {
    const quarantineRef = this.quarantineKey(taskId, this.now().getTime());
    await this.client.set(quarantineRef, JSON.stringify({ taskId, raw, error: String(error) }));
    await this.client.del(this.checkpointKey(taskId));
    return quarantineRef;
  }

  async acquireResumeLease(taskId: string, ownerId: string): Promise<ResumeLeaseResult> {
    const leaseKey = this.leaseKey(taskId);
    const acquired = await this.client.set(leaseKey, ownerId, { NX: true, PX: this.leaseTtlMs });
    if (acquired !== "OK") {
      return { acquired: false, ownerId: await this.client.get(leaseKey) };
    }

    const fencingToken = await this.client.incr(this.fenceKey(taskId));
    return {
      acquired: true,
      lease: {
        taskId,
        ownerId,
        fencingToken,
        expiresAt: new Date(this.now().getTime() + this.leaseTtlMs).toISOString(),
      },
    };
  }

  async renewLease(taskId: string, ownerId: string): Promise<boolean> {
    const renewed = await this.client.eval(RENEW_LEASE_SCRIPT, {
      keys: [this.leaseKey(taskId)],
      arguments: [ownerId, String(this.leaseTtlMs)],
    });
    return renewed === 1;
  }

  async releaseLease(taskId: string, ownerId: string): Promise<boolean> {
    const released = await this.client.eval(RELEASE_LEASE_SCRIPT, {
      keys: [this.leaseKey(taskId)],
      arguments: [ownerId],
    });
    return released === 1;
  }

  async preventDuplicateResume(taskId: string, ownerId: string): Promise<ResumeLeaseResult> {
    return this.acquireResumeLease(taskId, ownerId);
  }

  private async assertLeaseOwner(
    taskId: string,
    ownerId: string,
    fencingToken: number,
  ): Promise<void> {
    const currentOwner = await this.client.get(this.leaseKey(taskId));
    if (currentOwner !== ownerId) {
      throw new Error(
        `Cannot write checkpoint for ${taskId}: lease is owned by ${currentOwner ?? "nobody"}`,
      );
    }

    const currentFenceRaw = await this.client.get(this.fenceKey(taskId));
    const currentFence = currentFenceRaw ? Number(currentFenceRaw) : fencingToken;
    if (!Number.isFinite(currentFence) || fencingToken < currentFence) {
      throw new Error(`Cannot write checkpoint for ${taskId}: stale fencing token ${fencingToken}`);
    }
  }

  private checkpointKey(taskId: string): string {
    return `${this.keyPrefix}:checkpoint:${taskId}`;
  }

  private leaseKey(taskId: string): string {
    return `${this.keyPrefix}:lease:${taskId}`;
  }

  private fenceKey(taskId: string): string {
    return `${this.keyPrefix}:fence:${taskId}`;
  }

  private quarantineKey(taskId: string, timestampMs: number): string {
    return `${this.keyPrefix}:checkpoint-quarantine:${taskId}:${timestampMs}`;
  }
}

export const RENEW_LEASE_SCRIPT = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("PEXPIRE", KEYS[1], ARGV[2])
end
return 0
`;

export const RELEASE_LEASE_SCRIPT = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

function validateCheckpoint(taskId: string, checkpoint: CheckpointRecord): void {
  if (
    !checkpoint ||
    checkpoint.taskId !== taskId ||
    typeof checkpoint.workerId !== "string" ||
    typeof checkpoint.fencingToken !== "number" ||
    checkpoint.fencingToken <= 0 ||
    typeof checkpoint.updatedAt !== "string" ||
    !checkpoint.payload ||
    typeof checkpoint.payload !== "object"
  ) {
    throw new Error("Invalid checkpoint schema");
  }
}
