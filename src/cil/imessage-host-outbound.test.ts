import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createImessageDirectOutboundPayload,
  validateImessageDirectOutboundPayload,
} from "./imessage-direct-outbound.ts";
import {
  handleHostImessageOutboundRequest,
  loadHostImessageOutboundSentKeys,
  persistHostImessageOutboundSentKeys,
  sendHostImessageWithOsascript,
} from "./imessage-host-outbound.ts";

let tmpRoot: string | undefined;

afterEach(async () => {
  if (tmpRoot) {
    await rm(tmpRoot, { recursive: true, force: true });
    tmpRoot = undefined;
  }
});

describe("iMessage direct outbound validation", () => {
  it("accepts only the exact allowlisted direct session and recipient", () => {
    const payload = createImessageDirectOutboundPayload({
      text: "Hello from OC",
      replyToMessageId: "44405",
    });

    expect(validateImessageDirectOutboundPayload(payload as Record<string, unknown>)).toMatchObject(
      { ok: true },
    );
    expect(
      validateImessageDirectOutboundPayload({
        ...payload,
        recipient: "+15551234567",
      } as Record<string, unknown>),
    ).toEqual({ ok: false, reason: "recipient-not-allowed" });
    expect(
      validateImessageDirectOutboundPayload({
        ...payload,
        session: "agent:main:main",
      } as Record<string, unknown>),
    ).toEqual({ ok: false, reason: "session-not-allowed" });
    expect(
      validateImessageDirectOutboundPayload({
        ...payload,
        text: "",
        bodyHash: "",
      } as Record<string, unknown>),
    ).toEqual({ ok: false, reason: "empty-text" });
  });

  it("does not mark failed sends as sent", async () => {
    const payload = createImessageDirectOutboundPayload({ text: "Hello from OC" });
    const sentKeys = new Set<string>();
    const result = await handleHostImessageOutboundRequest({
      payload: payload as unknown as Record<string, unknown>,
      sentKeys,
      send: async () => {
        throw new Error("Messages automation denied");
      },
    });

    expect(result).toMatchObject({ ok: false, status: "failed" });
    expect(sentKeys.size).toBe(0);
  });

  it("persists sent dedupe keys after a successful send", async () => {
    tmpRoot = await mkdtemp(join(tmpdir(), "openclaw-imessage-outbound-"));
    const statePath = join(tmpRoot, "sent.json");
    const payload = createImessageDirectOutboundPayload({
      text: "Hello from OC",
      replyToMessageId: "44405",
    });
    const sentKeys = await loadHostImessageOutboundSentKeys(statePath);

    const result = await handleHostImessageOutboundRequest({
      payload: payload as unknown as Record<string, unknown>,
      sentKeys,
      send: async () => undefined,
      persistSentKey: async () => {
        await persistHostImessageOutboundSentKeys(sentKeys, statePath);
      },
    });
    const loaded = await loadHostImessageOutboundSentKeys(statePath);

    expect(result).toMatchObject({ ok: true, status: "sent" });
    expect(loaded.size).toBe(1);
    const duplicate = await handleHostImessageOutboundRequest({
      payload: payload as unknown as Record<string, unknown>,
      sentKeys: loaded,
      send: async () => {
        throw new Error("duplicate should not send");
      },
    });
    expect(duplicate).toMatchObject({ ok: true, status: "deduped" });
  });

  it("invokes osascript with recipient and text as arguments", async () => {
    const payload = createImessageDirectOutboundPayload({ text: "Hello from OC" });
    const execFile = vi.fn((_bin, _args, _opts, callback) => {
      callback(null);
    });

    await sendHostImessageWithOsascript(payload!, execFile as never);

    expect(execFile).toHaveBeenCalledWith(
      "/usr/bin/osascript",
      expect.arrayContaining(["+16315228615", "Hello from OC"]),
      expect.objectContaining({ timeout: 30_000 }),
      expect.any(Function),
    );
  });
});
