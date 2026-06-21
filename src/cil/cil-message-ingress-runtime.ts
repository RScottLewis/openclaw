import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { promisify } from "node:util";
import type { OpenClawConfig } from "../config/types.openclaw.ts";
import {
  CIL_GATEWAY_COMMAND_SUBJECTS,
  CIL_MESSAGE_INGRESS_DEFAULTS,
  CilMessageIngressMonitor,
  hashNormalizedBody,
  type CilIngressMessage,
  type CilMonitorPublishFn,
} from "./cil-message-ingress-monitor.ts";
import { NatsJetStreamAdapter } from "./nats-jetstream-adapter.ts";

const execFileAsync = promisify(execFile);

export const ENABLE_CIL_MESSAGE_INGRESS_MONITOR = "ENABLE_CIL_MESSAGE_INGRESS_MONITOR" as const;

export type CilMessageIngressMonitorConfig = {
  enabled?: boolean;
  mode?: "test-only";
  imessage?: {
    enabled?: boolean;
    dbPath?: string;
  };
  bluebubbles?: {
    enabled?: boolean;
  };
  pollIntervalMs?: number;
  lookbackMs?: number;
  allowedSenders?: string[];
  allowedCommands?: string[];
};

export type CilConfig = {
  messageIngressMonitor?: CilMessageIngressMonitorConfig;
  nats?: {
    url?: string;
    stream?: string;
    durableName?: string;
  };
};

export type RuntimeLogger = {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  debug?(message: string): void;
};

export type StartedCilMessageIngressMonitor = {
  stop(): void;
  pollOnce(): Promise<void>;
};

export function isCilMessageIngressMonitorEnabled(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    cfg.cil?.messageIngressMonitor?.enabled === true ||
    env[ENABLE_CIL_MESSAGE_INGRESS_MONITOR] === "1" ||
    env[ENABLE_CIL_MESSAGE_INGRESS_MONITOR] === "true"
  );
}

export async function startCilMessageIngressMonitorRuntime(params: {
  cfg: OpenClawConfig;
  log: RuntimeLogger;
  env?: NodeJS.ProcessEnv;
}): Promise<StartedCilMessageIngressMonitor | null> {
  const env = params.env ?? process.env;
  if (!isCilMessageIngressMonitorEnabled(params.cfg, env)) {
    return null;
  }

  const monitorConfig = params.cfg.cil?.messageIngressMonitor ?? {};
  const natsUrl = params.cfg.cil?.nats?.url ?? env.CIL_NATS_URL;
  const natsStream = params.cfg.cil?.nats?.stream ?? env.CIL_NATS_STREAM ?? "CIL";
  const durableName = params.cfg.cil?.nats?.durableName ?? env.CIL_NATS_DURABLE ?? "oc-cil-ingress";
  const adapter = natsUrl
    ? new NatsJetStreamAdapter({
        servers: natsUrl,
        stream: natsStream,
        durableName,
        subjects: Object.values(CIL_GATEWAY_COMMAND_SUBJECTS),
      })
    : null;
  if (adapter) {
    await adapter.connect();
  }

  const publish: CilMonitorPublishFn = async (subject, payload) => {
    if (adapter) {
      await adapter.publish(subject, payload, {
        messageId: `cil-ingress:${subject}:${hashNormalizedBody(JSON.stringify(payload))}`,
      });
      return;
    }
    params.log.warn(
      `CilMessageIngressMonitor has no CIL_NATS_URL/cil.nats.url; observed ${subject} but did not publish to NATS`,
    );
  };

  const dbPath = expandHome(
    monitorConfig.imessage?.dbPath ??
      params.cfg.channels?.imessage?.dbPath ??
      "~/Library/Messages/chat.db",
  );
  const monitor = new CilMessageIngressMonitor({
    reader: (since) => readRecentImessageCommands({ dbPath, since }),
    publish,
    mode: monitorConfig.mode ?? "test-only",
    pollIntervalMs: monitorConfig.pollIntervalMs ?? CIL_MESSAGE_INGRESS_DEFAULTS.pollIntervalMs,
    lookbackMs: monitorConfig.lookbackMs ?? CIL_MESSAGE_INGRESS_DEFAULTS.lookbackMs,
    allowedSenders: monitorConfig.allowedSenders ?? CIL_MESSAGE_INGRESS_DEFAULTS.allowedSenders,
    allowedCommands: monitorConfig.allowedCommands ?? CIL_MESSAGE_INGRESS_DEFAULTS.allowedCommands,
  });

  const pollOnce = async () => {
    try {
      const result = await monitor.pollOnce();
      params.log.info(
        `CilMessageIngressMonitor poll complete accepted=${result.accepted} rejected=${result.rejected}`,
      );
    } catch (error) {
      params.log.error(`CilMessageIngressMonitor poll failed: ${String(error)}`);
    }
  };
  await pollOnce();
  const interval = setInterval(pollOnce, monitor.pollIntervalMs);
  interval.unref?.();
  params.log.info(
    `CilMessageIngressMonitor started mode=${monitor.mode} pollIntervalMs=${monitor.pollIntervalMs} lookbackMs=${monitor.lookbackMs}`,
  );

  return {
    stop: () => {
      clearInterval(interval);
      void adapter
        ?.close()
        .catch((error) =>
          params.log.warn(`CilMessageIngressMonitor NATS close failed: ${String(error)}`),
        );
    },
    pollOnce,
  };
}

function expandHome(value: string): string {
  return value === "~" || value.startsWith("~/") ? value.replace(/^~(?=\/|$)/, homedir()) : value;
}

export async function readRecentImessageCommands(params: {
  dbPath: string;
  since: Date;
}): Promise<CilIngressMessage[]> {
  return readRecentImessageBridgeMessages({ ...params, cilOnly: true });
}

export async function readRecentImessageBridgeMessages(params: {
  dbPath: string;
  since: Date;
  cilOnly?: boolean;
}): Promise<CilIngressMessage[]> {
  const sinceSeconds = Math.floor(params.since.getTime() / 1000);
  const textPredicate = params.cilOnly
    ? "and m.text like '[CIL-%'"
    : "and coalesce(m.text,'') <> ''";
  const sql = `select m.ROWID as messageId, datetime(m.date/1000000000 + strftime('%s','2001-01-01'),'unixepoch') || 'Z' as timestamp, h.id as sender, coalesce(m.text,'') as body, m.guid as guid, case when exists (select 1 from chat_message_join cmj join chat_handle_join chj on chj.chat_id=cmj.chat_id where cmj.message_id=m.ROWID group by cmj.chat_id having count(chj.handle_id) > 1) then 1 else 0 end as isGroup from message m left join handle h on m.handle_id=h.ROWID where m.is_from_me=0 and m.date > ((${sinceSeconds})-strftime('%s','2001-01-01'))*1000000000 ${textPredicate} order by m.date asc limit 100;`;
  const { stdout } = await execFileAsync("sqlite3", ["-readonly", "-json", params.dbPath, sql], {
    timeout: 10_000,
    maxBuffer: 1024 * 1024,
  });
  if (!stdout.trim()) {
    return [];
  }
  const rows = JSON.parse(stdout) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    channel: "imessage",
    messageId: String(row.messageId),
    timestamp: String(row.timestamp),
    sender: String(row.sender ?? ""),
    body: String(row.body ?? ""),
    isGroup: Number(row.isGroup ?? 0) === 1,
  }));
}
