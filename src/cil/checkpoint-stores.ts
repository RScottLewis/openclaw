import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export type CheckpointRecord = {
  taskId: string;
  workerId: string;
  state: "suspended" | "resuming" | "resumed" | "completed" | "failed";
  fencingToken: number;
  updatedAt: string;
  payload: Record<string, unknown>;
};

export type CheckpointReadResult =
  | { status: "found"; checkpoint: CheckpointRecord }
  | { status: "missing" }
  | { status: "corrupt"; quarantineRef: string; error: string };

export interface CheckpointStore {
  read(taskId: string): Promise<CheckpointReadResult>;
  write(checkpoint: CheckpointRecord): Promise<void>;
  quarantine(taskId: string, raw: string, error: unknown): Promise<string>;
}

export class MemoryCheckpointStore implements CheckpointStore {
  private readonly checkpoints = new Map<string, string>();
  private readonly quarantined = new Map<string, string>();

  async read(taskId: string): Promise<CheckpointReadResult> {
    const raw = this.checkpoints.get(taskId);
    if (!raw) {
      return { status: "missing" };
    }
    return parseCheckpoint(taskId, raw, (error) => this.quarantine(taskId, raw, error));
  }

  async write(checkpoint: CheckpointRecord): Promise<void> {
    this.checkpoints.set(checkpoint.taskId, JSON.stringify(checkpoint));
  }

  async quarantine(taskId: string, raw: string, error: unknown): Promise<string> {
    const quarantineRef = `memory://checkpoint-quarantine/${taskId}/${Date.now()}`;
    this.quarantined.set(quarantineRef, JSON.stringify({ taskId, raw, error: String(error) }));
    this.checkpoints.delete(taskId);
    return quarantineRef;
  }

  async injectRaw(taskId: string, raw: string): Promise<void> {
    this.checkpoints.set(taskId, raw);
  }

  getQuarantined(quarantineRef: string): string | undefined {
    return this.quarantined.get(quarantineRef);
  }
}

export class FileCheckpointStore implements CheckpointStore {
  constructor(private readonly rootDir: string) {}

  async read(taskId: string): Promise<CheckpointReadResult> {
    const path = this.checkpointPath(taskId);
    let raw: string;
    try {
      raw = await readFile(path, "utf8");
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") {
        return { status: "missing" };
      }
      throw error;
    }
    return parseCheckpoint(taskId, raw, (parseError) => this.quarantine(taskId, raw, parseError));
  }

  async write(checkpoint: CheckpointRecord): Promise<void> {
    const path = this.checkpointPath(checkpoint.taskId);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(checkpoint), "utf8");
  }

  async quarantine(taskId: string, raw: string, error: unknown): Promise<string> {
    const path = this.checkpointPath(taskId);
    const quarantinePath = join(
      this.rootDir,
      "quarantine",
      `${safeTaskId(taskId)}-${Date.now()}.json.corrupt`,
    );
    await mkdir(dirname(quarantinePath), { recursive: true });
    await writeFile(`${quarantinePath}.reason`, String(error), "utf8");
    await writeFile(quarantinePath, raw, "utf8");
    try {
      await rename(path, `${path}.quarantined`);
    } catch (renameError) {
      if (!isNodeError(renameError) || renameError.code !== "ENOENT") {
        throw renameError;
      }
    }
    return quarantinePath;
  }

  private checkpointPath(taskId: string): string {
    return join(this.rootDir, "checkpoints", `${safeTaskId(taskId)}.json`);
  }
}

async function parseCheckpoint(
  taskId: string,
  raw: string,
  quarantine: (error: unknown) => Promise<string>,
): Promise<CheckpointReadResult> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isCheckpointRecord(parsed) || parsed.taskId !== taskId) {
      throw new Error("Invalid checkpoint schema");
    }
    return { status: "found", checkpoint: parsed };
  } catch (error) {
    const quarantineRef = await quarantine(error);
    return { status: "corrupt", quarantineRef, error: String(error) };
  }
}

function isCheckpointRecord(value: unknown): value is CheckpointRecord {
  if (!value || typeof value !== "object") {
    return false;
  }
  const record = value as CheckpointRecord;
  return (
    typeof record.taskId === "string" &&
    typeof record.workerId === "string" &&
    typeof record.state === "string" &&
    typeof record.fencingToken === "number" &&
    Number.isInteger(record.fencingToken) &&
    record.fencingToken > 0 &&
    typeof record.updatedAt === "string" &&
    typeof record.payload === "object" &&
    record.payload !== null
  );
}

function safeTaskId(taskId: string): string {
  return taskId.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
