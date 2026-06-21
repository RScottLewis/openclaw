#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  EMAIL_SEARCH_SUBJECTS,
  createEmailSearchErrorResult,
  createEmailSearchOkResult,
  normalizeEmailSearchRequest,
  type EmailSearchMessage,
  type EmailSearchRequest,
} from "../src/cil/email-search.ts";
import { NatsCoreAdapter } from "../src/cil/nats-core-adapter.ts";

type GmailSearchFn = (request: EmailSearchRequest) => Promise<EmailSearchMessage[]>;

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  await main();
}

async function main(): Promise<void> {
  const natsUrl = process.env.CIL_NATS_URL ?? "nats://127.0.0.1:4222";
  const connectorCommand = process.env.CODEX_GMAIL_SEARCH_COMMAND;
  const once = new Set(process.argv.slice(2)).has("--once");
  const adapter = new NatsCoreAdapter({
    servers: natsUrl,
    name: "openclaw-cil-codex-email-search-worker",
  });
  const search = createCommandBackedGmailSearch(connectorCommand);

  await adapter.connect();
  console.log(
    JSON.stringify({
      worker: "openclaw-cil-codex-email-search-worker",
      status: "connected",
      natsUrl: redactNatsUrl(natsUrl),
      requestSubject: EMAIL_SEARCH_SUBJECTS.request,
      resultSubject: EMAIL_SEARCH_SUBJECTS.result,
      connector: connectorCommand ? "command" : "unavailable",
      checkedAt: new Date().toISOString(),
    }),
  );

  await adapter.subscribe(EMAIL_SEARCH_SUBJECTS.request, async (subject, payload) => {
    await handleEmailSearchRequest({
      subject,
      payload,
      search,
      publish: async (publishSubject, resultPayload) => {
        await adapter.publish(publishSubject, {
          ...resultPayload,
          dedupeHash: hashPayload(resultPayload),
        });
      },
    });
    if (once) {
      await adapter.close();
    }
  });

  if (once) {
    setTimeout(() => {
      void adapter.close().finally(() => process.exit(0));
    }, 30_000).unref();
  }
}

export async function handleEmailSearchRequest(params: {
  subject: string;
  payload: Record<string, unknown>;
  search: GmailSearchFn;
  publish: (subject: string, payload: Record<string, unknown>) => Promise<void>;
}): Promise<"ok" | "error"> {
  const normalized = normalizeEmailSearchRequest(params.payload);
  if (!normalized.ok) {
    const result = createEmailSearchErrorResult({
      correlationId: normalized.correlationId,
      errorType: normalized.errorType,
      message: normalized.message,
    });
    await params.publish(EMAIL_SEARCH_SUBJECTS.error, result);
    logWorker("rejected", {
      subject: params.subject,
      correlationId: normalized.correlationId,
      errorType: normalized.errorType,
    });
    return "error";
  }

  const request = normalized.request;
  try {
    const messages = await params.search(request);
    const result = createEmailSearchOkResult({
      correlationId: request.correlationId,
      messages: messages.slice(0, request.maxResults),
    });
    await params.publish(EMAIL_SEARCH_SUBJECTS.result, result);
    logWorker("published", {
      subject: EMAIL_SEARCH_SUBJECTS.result,
      correlationId: request.correlationId,
      count: result.count,
      sideEffects: "none",
    });
    return "ok";
  } catch (error) {
    const result = createEmailSearchErrorResult({
      correlationId: request.correlationId,
      errorType: classifySearchError(error),
      message: error instanceof Error ? error.message : String(error),
    });
    const subject =
      result.errorType === "GMAIL_CONNECTOR_UNAVAILABLE"
        ? EMAIL_SEARCH_SUBJECTS.degraded
        : EMAIL_SEARCH_SUBJECTS.error;
    await params.publish(subject, result);
    logWorker("failed", {
      subject,
      correlationId: request.correlationId,
      errorType: result.errorType,
      sideEffects: "none",
    });
    return "error";
  }
}

function createCommandBackedGmailSearch(command: string | undefined): GmailSearchFn {
  if (!command) {
    return async () => {
      throw new Error("GMAIL_CONNECTOR_UNAVAILABLE: CODEX_GMAIL_SEARCH_COMMAND is not configured");
    };
  }

  return async (request) => {
    const output = await runConnectorCommand(command, {
      correlationId: request.correlationId,
      query: request.query,
      maxResults: request.maxResults,
      readOnly: true,
      includeBodies: false,
      includeAttachments: false,
    });
    const parsed = JSON.parse(output) as unknown;
    if (!isRecord(parsed) || !Array.isArray(parsed.messages)) {
      throw new Error("GMAIL_CONNECTOR_UNAVAILABLE: connector returned invalid JSON");
    }
    return parsed.messages.map((message) => {
      if (!isRecord(message)) {
        return {};
      }
      return {
        ...(typeof message.date === "string" ? { date: message.date } : {}),
        ...(typeof message.from === "string" ? { from: message.from } : {}),
        ...(typeof message.subject === "string" ? { subject: message.subject } : {}),
        ...(typeof message.snippet === "string" ? { snippet: message.snippet } : {}),
      };
    });
  };
}

function runConnectorCommand(command: string, request: Record<string, unknown>): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      shell: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) {
        resolve(stdout);
        return;
      }
      reject(new Error(stderr.trim() || `connector exited with code ${code}`));
    });
    child.stdin.end(JSON.stringify(request));
  });
}

function classifySearchError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("GMAIL_AUTH_MISSING")) {
    return "GMAIL_AUTH_MISSING" as const;
  }
  if (message.includes("GMAIL_CONNECTOR_UNAVAILABLE")) {
    return "GMAIL_CONNECTOR_UNAVAILABLE" as const;
  }
  if (message.includes("QUERY_REJECTED")) {
    return "QUERY_REJECTED" as const;
  }
  if (message.includes("usage limit") || message.includes("Rate-limited")) {
    return "CODEX_RATE_LIMITED" as const;
  }
  return "UNKNOWN" as const;
}

function hashPayload(payload: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function redactNatsUrl(value: string): string {
  return value.replace(/:\/\/([^:@/]+):([^@/]+)@/, "://[redacted]:[redacted]@");
}

function logWorker(status: string, fields: Record<string, unknown>): void {
  console.log(
    JSON.stringify({
      worker: "openclaw-cil-codex-email-search-worker",
      status,
      ...fields,
      checkedAt: new Date().toISOString(),
    }),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
