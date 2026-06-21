#!/usr/bin/env node
import { homedir } from "node:os";
import {
  CIL_MESSAGE_INGRESS_DEFAULTS,
  CilMessageIngressMonitor,
} from "../src/cil/cil-message-ingress-monitor.ts";
import { readRecentImessageCommands } from "../src/cil/cil-message-ingress-runtime.ts";
import { readConfigFileSnapshot } from "../src/config/io.ts";

function expandHome(value: string): string {
  return value === "~" || value.startsWith("~/") ? value.replace(/^~(?=\/|$)/, homedir()) : value;
}

const snapshot = await readConfigFileSnapshot();
const cfg = snapshot.config;
const monitorConfig = cfg.cil?.messageIngressMonitor ?? {};
const dbPath = expandHome(
  monitorConfig.imessage?.dbPath ?? cfg.channels?.imessage?.dbPath ?? "~/Library/Messages/chat.db",
);
const publications: Array<{ subject: string; payload: Record<string, unknown> }> = [];
const monitor = new CilMessageIngressMonitor({
  reader: (since) => readRecentImessageCommands({ dbPath, since }),
  publish: (subject, payload) => {
    publications.push({ subject, payload });
  },
  mode: monitorConfig.mode ?? "test-only",
  pollIntervalMs: monitorConfig.pollIntervalMs ?? CIL_MESSAGE_INGRESS_DEFAULTS.pollIntervalMs,
  lookbackMs: monitorConfig.lookbackMs ?? CIL_MESSAGE_INGRESS_DEFAULTS.lookbackMs,
  allowedSenders: monitorConfig.allowedSenders ?? CIL_MESSAGE_INGRESS_DEFAULTS.allowedSenders,
  allowedCommands: monitorConfig.allowedCommands ?? CIL_MESSAGE_INGRESS_DEFAULTS.allowedCommands,
});

const result = await monitor.pollOnce();
console.log(JSON.stringify({ dbPath, result, publications }, null, 2));
