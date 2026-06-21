#!/usr/bin/env node
import {
  CIL_GATEWAY_COMMAND_SUBJECTS,
  CIL_MESSAGE_INGRESS_DEFAULTS,
  CilMessageIngressMonitor,
  IMESSAGE_DIRECT_MESSAGE_SUBJECTS,
  IMESSAGE_DIRECT_SESSION_KEY,
  hashNormalizedBody,
  type CilMonitorPublishFn,
} from "../src/cil/cil-message-ingress-monitor.ts";
import { readRecentImessageBridgeMessages } from "../src/cil/cil-message-ingress-runtime.ts";
import { isImessageDirectOutboundEnabled } from "../src/cil/imessage-direct-outbound.ts";
import {
  handleHostImessageOutboundRequest,
  loadHostImessageOutboundSentBodyHashes,
  loadHostImessageOutboundSentKeys,
  persistHostImessageOutboundSentBodyHashes,
  persistHostImessageOutboundSentKeys,
  sendHostImessageWithOsascript,
} from "../src/cil/imessage-host-outbound.ts";
import { NatsCoreAdapter } from "../src/cil/nats-core-adapter.ts";

const args = new Set(process.argv.slice(2));
const once = args.has("--once");
const dbPath =
  process.env.CIL_IMESSAGE_DB_PATH ??
  `${process.env.HOME ?? "/Users/user"}/Library/Messages/chat.db`;
const natsUrl = process.env.CIL_NATS_URL ?? "nats://127.0.0.1:4222";
const pollIntervalMs = parsePositiveInt(
  process.env.CIL_POLL_INTERVAL_MS,
  CIL_MESSAGE_INGRESS_DEFAULTS.pollIntervalMs,
);
const lookbackMs = parsePositiveInt(
  process.env.CIL_LOOKBACK_MS,
  CIL_MESSAGE_INGRESS_DEFAULTS.lookbackMs,
);
const natsConnectRetryMs = parsePositiveInt(process.env.CIL_NATS_CONNECT_RETRY_MS, 15_000);
const outboundEnabled = isImessageDirectOutboundEnabled(process.env);

const adapter = new NatsCoreAdapter({
  servers: natsUrl,
  name: "openclaw-cil-host-imessage-bridge",
});

await connectWithRetry();
const sentOutboundKeys = outboundEnabled ? await loadHostImessageOutboundSentKeys() : new Set();
const sentOutboundBodyHashes = outboundEnabled
  ? new Set([
      ...(await loadHostImessageOutboundSentBodyHashes()),
      ...extractBodyHashesFromSentKeys(sentOutboundKeys),
    ])
  : new Set();
if (outboundEnabled) {
  await adapter.subscribe(IMESSAGE_DIRECT_MESSAGE_SUBJECTS.send, async (subject, payload) => {
    const result = await handleHostImessageOutboundRequest({
      payload,
      sentKeys: sentOutboundKeys,
      send: sendHostImessageWithOsascript,
      persistSentKey: async () => {
        if (resultBodyHash(payload)) {
          sentOutboundBodyHashes.add(resultBodyHash(payload)!);
          await persistHostImessageOutboundSentBodyHashes(sentOutboundBodyHashes);
        }
        await persistHostImessageOutboundSentKeys(sentOutboundKeys);
      },
    });
    if (result.ok) {
      console.log(
        JSON.stringify({
          bridge: "openclaw-cil-host-imessage-bridge",
          direction: "outbound",
          subject,
          status: result.status,
          bodyHash: result.bodyHash,
          checkedAt: new Date().toISOString(),
        }),
      );
    } else {
      console.error(
        JSON.stringify({
          bridge: "openclaw-cil-host-imessage-bridge",
          direction: "outbound",
          subject,
          status: result.status,
          reason: result.reason,
          ...(result.bodyHash ? { bodyHash: result.bodyHash } : {}),
          checkedAt: new Date().toISOString(),
        }),
      );
    }
  });
  console.log(
    JSON.stringify({
      bridge: "openclaw-cil-host-imessage-bridge",
      direction: "outbound",
      status: "subscribed",
      subject: IMESSAGE_DIRECT_MESSAGE_SUBJECTS.send,
      checkedAt: new Date().toISOString(),
    }),
  );
}

const publish: CilMonitorPublishFn = async (subject, payload) => {
  await adapter.publish(subject, {
    ...payload,
    dedupeHash: hashNormalizedBody(JSON.stringify(payload)),
  });
};

const monitor = new CilMessageIngressMonitor({
  reader: (since) => readRecentImessageBridgeMessages({ dbPath, since }),
  publish,
  mode: "test-only",
  pollIntervalMs,
  lookbackMs,
  allowedSenders: CIL_MESSAGE_INGRESS_DEFAULTS.allowedSenders,
  allowedCommands: CIL_MESSAGE_INGRESS_DEFAULTS.allowedCommands,
  normalMessages: {
    enabled: true,
    ignoredBodyHashes: sentOutboundBodyHashes,
    receivedSubject: IMESSAGE_DIRECT_MESSAGE_SUBJECTS.received,
    sessionKey: IMESSAGE_DIRECT_SESSION_KEY,
  },
});

async function pollOnce(): Promise<void> {
  const result = await monitor.pollOnce();
  console.log(
    JSON.stringify({
      bridge: "openclaw-cil-host-imessage-bridge",
      status: "ok",
      accepted: result.accepted,
      rejected: result.rejected,
      rejectionReasons: result.rejections,
      publications: result.publications.map((item) => item.subject),
      checkedAt: new Date().toISOString(),
    }),
  );
}

try {
  await pollOnce();
  if (once) {
    await adapter.close();
  } else {
    const interval = setInterval(() => {
      void pollOnce().catch((error) => {
        console.error(`openclaw-cil-host-imessage-bridge poll failed: ${String(error)}`);
      });
    }, monitor.pollIntervalMs);
    const shutdown = async () => {
      clearInterval(interval);
      await adapter.close().catch(() => undefined);
      process.exit(0);
    };
    process.once("SIGTERM", () => {
      void shutdown();
    });
    process.once("SIGINT", () => {
      void shutdown();
    });
  }
} catch (error) {
  await adapter.close().catch(() => undefined);
  throw error;
}

async function connectWithRetry(): Promise<void> {
  for (;;) {
    try {
      await adapter.connect();
      console.log(
        JSON.stringify({
          bridge: "openclaw-cil-host-imessage-bridge",
          status: "connected",
          natsUrl: redactNatsUrl(natsUrl),
          connectedAt: new Date().toISOString(),
        }),
      );
      return;
    } catch (error) {
      console.error(
        JSON.stringify({
          bridge: "openclaw-cil-host-imessage-bridge",
          status: "nats-connect-retry",
          natsUrl: redactNatsUrl(natsUrl),
          retryInMs: natsConnectRetryMs,
          error: String(error),
          checkedAt: new Date().toISOString(),
        }),
      );
      await sleep(natsConnectRetryMs);
    }
  }
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function redactNatsUrl(value: string): string {
  return value.replace(/:\/\/([^:@/]+):([^@/]+)@/, "://[redacted]:[redacted]@");
}

function resultBodyHash(payload: Record<string, unknown>): string | undefined {
  return typeof payload.bodyHash === "string" && payload.bodyHash.length > 0
    ? payload.bodyHash
    : undefined;
}

function extractBodyHashesFromSentKeys(keys: ReadonlySet<string>): string[] {
  return [...keys]
    .map((key) => key.match(/([a-f0-9]{64})$/i)?.[1])
    .filter((value): value is string => Boolean(value));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
