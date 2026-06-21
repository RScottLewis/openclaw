import { execFile as execFileCallback } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  createImessageDirectOutboundDedupeKey,
  type ImessageDirectOutboundPayload,
  type ImessageDirectOutboundValidation,
  validateImessageDirectOutboundPayload,
} from "./imessage-direct-outbound.ts";

export const DEFAULT_IMESSAGE_OUTBOUND_STATE_PATH = join(
  homedir(),
  ".openclaw",
  "state",
  "cil-host-imessage-bridge-sent.json",
);
export const DEFAULT_IMESSAGE_OUTBOUND_BODY_HASH_STATE_PATH = join(
  homedir(),
  ".openclaw",
  "state",
  "cil-host-imessage-bridge-sent-body-hashes.json",
);

export type HostImessageOutboundResult =
  | { ok: true; status: "sent"; dedupeKey: string; bodyHash: string }
  | { ok: true; status: "deduped"; dedupeKey: string; bodyHash: string }
  | { ok: false; status: "rejected" | "failed"; reason: string; bodyHash?: string };

export type HostImessageSendFn = (
  payload: ImessageDirectOutboundPayload,
) => Promise<{ messageId?: string } | void>;

export async function handleHostImessageOutboundRequest(params: {
  payload: Record<string, unknown>;
  sentKeys: Set<string>;
  send: HostImessageSendFn;
  persistSentKey?: (key: string) => Promise<void>;
}): Promise<HostImessageOutboundResult> {
  const validation = validateImessageDirectOutboundPayload(params.payload);
  if (!validation.ok) {
    return { ok: false, status: "rejected", reason: validation.reason };
  }
  const { payload, dedupeKey } = validation;
  if (params.sentKeys.has(dedupeKey)) {
    return { ok: true, status: "deduped", dedupeKey, bodyHash: payload.bodyHash };
  }
  try {
    await params.send(payload);
    params.sentKeys.add(dedupeKey);
    await params.persistSentKey?.(dedupeKey);
    return { ok: true, status: "sent", dedupeKey, bodyHash: payload.bodyHash };
  } catch (error) {
    return {
      ok: false,
      status: "failed",
      reason: String(error),
      bodyHash: payload.bodyHash,
    };
  }
}

export async function loadHostImessageOutboundSentKeys(
  path = DEFAULT_IMESSAGE_OUTBOUND_STATE_PATH,
): Promise<Set<string>> {
  return await loadStringSet(path);
}

export async function loadHostImessageOutboundSentBodyHashes(
  path = DEFAULT_IMESSAGE_OUTBOUND_BODY_HASH_STATE_PATH,
): Promise<Set<string>> {
  return await loadStringSet(path);
}

export async function persistHostImessageOutboundSentKeys(
  sentKeys: Set<string>,
  path = DEFAULT_IMESSAGE_OUTBOUND_STATE_PATH,
): Promise<void> {
  await persistStringSet(sentKeys, path);
}

export async function persistHostImessageOutboundSentBodyHashes(
  bodyHashes: Set<string>,
  path = DEFAULT_IMESSAGE_OUTBOUND_BODY_HASH_STATE_PATH,
): Promise<void> {
  await persistStringSet(bodyHashes, path);
}

async function loadStringSet(path: string): Promise<Set<string>> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
    if (!Array.isArray(parsed)) {
      return new Set();
    }
    return new Set(parsed.filter((value): value is string => typeof value === "string"));
  } catch (error) {
    if (isNodeErrno(error, "ENOENT")) {
      return new Set();
    }
    throw error;
  }
}

async function persistStringSet(values: Set<string>, path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify([...values].sort(), null, 2)}\n`, {
    mode: 0o600,
  });
}

export async function sendHostImessageWithOsascript(
  payload: ImessageDirectOutboundPayload,
  execFile: typeof execFileCallback = execFileCallback,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    execFile(
      "/usr/bin/osascript",
      [
        "-e",
        `
on run argv
  set targetHandle to item 1 of argv
  set messageText to item 2 of argv
  tell application "Messages"
    set targetService to 1st service whose service type = iMessage
    set targetBuddy to buddy targetHandle of targetService
    send messageText to targetBuddy
  end tell
end run
        `.trim(),
        payload.recipient,
        payload.text,
      ],
      { timeout: 30_000 },
      (error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      },
    );
  });
}

export function createHostImessageOutboundValidationSummary(
  validation: ImessageDirectOutboundValidation,
): string {
  if (!validation.ok) {
    return `rejected reason=${validation.reason}`;
  }
  return `accepted bodyHash=${validation.payload.bodyHash} dedupeKey=${createImessageDirectOutboundDedupeKey(validation.payload)}`;
}

function isNodeErrno(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}
