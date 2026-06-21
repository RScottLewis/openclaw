import { createHash } from "node:crypto";
import { dispatchInboundMessageWithBufferedDispatcher } from "../auto-reply/dispatch.ts";
import type { MsgContext } from "../auto-reply/templating.ts";
import { resolveMainSessionKey } from "../config/sessions/main-session.ts";
import type { OpenClawConfig } from "../config/types.openclaw.ts";
import { enqueueSystemEvent } from "../infra/system-events.ts";
import { createChannelReplyPipeline } from "../plugin-sdk/channel-reply-pipeline.ts";
import { OcAiIncidentCoordinator } from "./ai-incident-coordinator.ts";
import {
  AiOperationsControlPlane,
  type AiOperationsHandleResult,
} from "./ai-operations-control-plane.ts";
import {
  CIL_GATEWAY_COMMAND_SUBJECTS,
  IMESSAGE_DIRECT_MESSAGE_SUBJECTS,
  IMESSAGE_DIRECT_SESSION_KEY,
} from "./cil-message-ingress-monitor.ts";
import type { RuntimeLogger } from "./cil-message-ingress-runtime.ts";
import { EMAIL_SEARCH_SUBJECTS, formatEmailSearchVisibleEvent } from "./email-search.ts";
import {
  CIL_IMESSAGE_OUTBOUND_ENABLED,
  createImessageDirectOutboundDedupeKey,
  createImessageDirectOutboundPayload,
  isImessageDirectOutboundEnabled,
  type ImessageDirectOutboundPayload,
} from "./imessage-direct-outbound.ts";
import { publishMainSessionOperatorNotification } from "./imessage-operator-notification.ts";
import {
  createAiOpsNatsBoundary,
  type AiOpsNatsBus,
  type AiOpsNatsBoundary,
} from "./nats-adapter-boundary.ts";
import { NatsCoreAdapter } from "./nats-core-adapter.ts";

export const ENABLE_OC_CIL_COMMAND_SUBSCRIBER = "ENABLE_OC_CIL_COMMAND_SUBSCRIBER" as const;
const OPERATOR_CHOICE_DISPLAY_ORDER = ["RESET", "REDUCE", "REROUTE", "CANCEL"] as const;
const ALLOWED_IMESSAGE_DIRECT_SENDER = "+16315228615" as const;
const directMessageProcessed = new Set<string>();
const outboundMessagePublished = new Set<string>();

export type StartedCilCommandSubscriber = {
  stop(): void;
  boundary: AiOpsNatsBoundary;
};

export function isCilCommandSubscriberEnabled(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    env[ENABLE_OC_CIL_COMMAND_SUBSCRIBER] === "1" ||
    env[ENABLE_OC_CIL_COMMAND_SUBSCRIBER] === "true" ||
    Boolean(cfg.cil?.nats?.url && env[ENABLE_OC_CIL_COMMAND_SUBSCRIBER] !== "false")
  );
}

export async function startCilCommandSubscriberRuntime(params: {
  cfg: OpenClawConfig;
  log: RuntimeLogger;
  env?: NodeJS.ProcessEnv;
}): Promise<StartedCilCommandSubscriber | null> {
  const env = params.env ?? process.env;
  if (!isCilCommandSubscriberEnabled(params.cfg, env)) {
    return null;
  }

  const natsUrl = params.cfg.cil?.nats?.url ?? env.CIL_NATS_URL;
  if (!natsUrl) {
    params.log.warn("CIL command subscriber enabled but no CIL_NATS_URL/cil.nats.url is set");
    return null;
  }

  const adapter = new NatsCoreAdapter({
    servers: natsUrl,
    name: "openclaw-cil-command-subscriber",
  });
  await adapter.connect();

  const publish = async (subject: string, payload: Record<string, unknown>) => {
    await adapter.publish(subject, {
      ...payload,
      dedupeHash: hashPayload(payload),
    });
  };
  const controlPlane = new AiOperationsControlPlane({ publish });
  const incidentCoordinator = new OcAiIncidentCoordinator({ publish });
  const boundary = createAiOpsNatsBoundary(controlPlane, { incidentCoordinator, publish });
  const bus: AiOpsNatsBus = {
    publish,
    subscribe: async (subject, handler) => {
      await adapter.subscribe(subject, async (messageSubject, payload) => {
        const metadata = describeCilPayload(payload);
        params.log.info(
          `CIL command subscriber received subject=${messageSubject} type=${metadata.type} source=${metadata.source} messageId=${metadata.messageId} bodyHash=${metadata.bodyHash}`,
        );
        try {
          await handler(messageSubject, payload);
          params.log.info(
            `CIL command subscriber handled subject=${messageSubject} type=${metadata.type}`,
          );
        } catch (error) {
          params.log.error(
            `CIL command subscriber failed subject=${messageSubject} type=${metadata.type}: ${String(error)}`,
          );
        }
      });
    },
  };

  await bus.subscribe(CIL_GATEWAY_COMMAND_SUBJECTS.received, async (subject, payload) => {
    const result: AiOperationsHandleResult = await boundary.handleMessage(subject, payload);
    const summary = describeCilHandleResult(result);
    const visible = formatCilOperatorVisibleEvent(payload, result);
    params.log.info(
      `CIL command subscriber handled subject=${subject} publications=${result.publications.length}`,
    );
    if (summary) {
      params.log.info(`CIL command subscriber result ${summary}`);
    }
    if (visible) {
      const sessionKey = resolveMainSessionKey(params.cfg);
      const queued = enqueueSystemEvent(visible.text, {
        sessionKey,
        contextKey: visible.contextKey,
        trusted: false,
      });
      params.log.info(
        `CIL command subscriber OC-visible event ${queued ? "created" : "deduped"} session=${sessionKey} type=${visible.type}`,
      );
    }
  });

  await bus.subscribe(IMESSAGE_DIRECT_MESSAGE_SUBJECTS.received, async (subject, payload) => {
    const visible = formatImessageDirectVisibleEvent(payload);
    const metadata = describeCilPayload(payload);
    if (!visible) {
      params.log.warn(
        `CIL command subscriber rejected direct iMessage event subject=${subject} messageId=${metadata.messageId} bodyHash=${metadata.bodyHash}`,
      );
      return;
    }
    if (directMessageProcessed.has(visible.contextKey)) {
      params.log.info(
        `CIL command subscriber direct iMessage event deduped after successful processing subject=${subject} session=${visible.sessionKey} messageId=${metadata.messageId} bodyHash=${metadata.bodyHash}`,
      );
      return;
    }
    params.log.info(
      `CIL command subscriber direct iMessage event accepted subject=${subject} session=${visible.sessionKey} messageId=${metadata.messageId} bodyHash=${metadata.bodyHash}`,
    );
    const result = await dispatchImessageDirectMessage({
      cfg: params.cfg,
      log: params.log,
      event: visible,
      env,
      publishOutbound: async (outboundPayload) => {
        await adapter.publish(IMESSAGE_DIRECT_MESSAGE_SUBJECTS.send, {
          ...outboundPayload,
          dedupeHash: hashPayload(outboundPayload),
        });
      },
    });
    if (!result.ok) {
      params.log.warn(
        `CIL command subscriber direct iMessage event failed before dedupe subject=${subject} session=${visible.sessionKey} messageId=${metadata.messageId} reason=${result.reason}`,
      );
      return;
    }
    directMessageProcessed.add(visible.contextKey);
    params.log.info(
      `CIL command subscriber direct iMessage event processed subject=${subject} session=${visible.sessionKey} messageId=${metadata.messageId} agentRun=${result.agentRunStarted ? "requested" : "skipped"} outbound=${result.outbound}`,
    );
  });
  await bus.subscribe(EMAIL_SEARCH_SUBJECTS.result, async (subject, payload) => {
    await handleEmailSearchResult({
      cfg: params.cfg,
      log: params.log,
      subject,
      payload,
      env,
      publishOutbound: async (outboundSubject, outboundPayload) => {
        await adapter.publish(outboundSubject, {
          ...outboundPayload,
          dedupeHash: hashPayload(outboundPayload),
        });
      },
    });
  });
  await bus.subscribe(EMAIL_SEARCH_SUBJECTS.error, async (subject, payload) => {
    await handleEmailSearchResult({
      cfg: params.cfg,
      log: params.log,
      subject,
      payload,
      env,
      publishOutbound: async (outboundSubject, outboundPayload) => {
        await adapter.publish(outboundSubject, {
          ...outboundPayload,
          dedupeHash: hashPayload(outboundPayload),
        });
      },
    });
  });
  await bus.subscribe(EMAIL_SEARCH_SUBJECTS.degraded, async (subject, payload) => {
    await handleEmailSearchResult({
      cfg: params.cfg,
      log: params.log,
      subject,
      payload,
      env,
      publishOutbound: async (outboundSubject, outboundPayload) => {
        await adapter.publish(outboundSubject, {
          ...outboundPayload,
          dedupeHash: hashPayload(outboundPayload),
        });
      },
    });
  });
  params.log.info(
    `CIL command subscriber started nats=${redactNatsUrl(natsUrl)} subject=${CIL_GATEWAY_COMMAND_SUBJECTS.received} directSubject=${IMESSAGE_DIRECT_MESSAGE_SUBJECTS.received} emailResultSubject=${EMAIL_SEARCH_SUBJECTS.result}`,
  );

  return {
    boundary,
    stop: () => {
      void adapter
        .close()
        .catch((error) =>
          params.log.warn(`CIL command subscriber NATS close failed: ${String(error)}`),
        );
    },
  };
}

export async function handleEmailSearchResult(params: {
  cfg: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  log: RuntimeLogger;
  publishOutbound?: (subject: string, payload: ImessageDirectOutboundPayload) => Promise<void>;
  subject: string;
  payload: Record<string, unknown>;
}): Promise<boolean> {
  const visible = formatEmailSearchVisibleEvent(params.payload);
  const correlationId =
    typeof params.payload.correlationId === "string" ? params.payload.correlationId : "unknown";
  const status = typeof params.payload.status === "string" ? params.payload.status : "unknown";
  if (!visible) {
    params.log.warn(
      `CIL command subscriber rejected email.search result subject=${params.subject} correlationId=${correlationId} status=${status}`,
    );
    return false;
  }
  const sessionKey = resolveMainSessionKey(params.cfg);
  const queued = enqueueSystemEvent(visible.text, {
    sessionKey,
    contextKey: visible.contextKey,
    trusted: false,
  });
  params.log.info(
    `CIL command subscriber OC-visible email.search event ${queued ? "created" : "deduped"} subject=${params.subject} session=${sessionKey} correlationId=${correlationId} status=${status}`,
  );
  const result = await publishMainSessionOperatorNotification({
    text: visible.text,
    correlationId: visible.contextKey,
    env: params.env,
    publishOutbound: params.publishOutbound,
  });
  params.log.info(
    `CIL command subscriber email.search outbound iMessage ${result} subject=${params.subject} session=${sessionKey} correlationId=${correlationId} status=${status}`,
  );
  return queued;
}

function hashPayload(payload: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function redactNatsUrl(value: string): string {
  return value.replace(/:\/\/([^:@/]+):([^@/]+)@/, "://[redacted]:[redacted]@");
}

function describeCilPayload(payload: Record<string, unknown>): {
  type: string;
  source: string;
  messageId: string;
  bodyHash: string;
} {
  const nested = isRecord(payload.command) ? payload.command : {};
  return {
    type: stringField(payload.type) ?? stringField(nested.type) ?? "unknown",
    source: stringField(payload.source) ?? stringField(nested.source) ?? "unknown",
    messageId: stringField(payload.messageId) ?? stringField(nested.messageId) ?? "unknown",
    bodyHash: stringField(payload.bodyHash) ?? stringField(nested.bodyHash) ?? "unknown",
  };
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function formatCilOperatorVisibleEvent(
  payload: Record<string, unknown>,
  result: AiOperationsHandleResult,
): { text: string; contextKey: string; type: string } | null {
  const metadata = describeCilPayload(payload);
  if (metadata.type === "CIL_PING") {
    return {
      type: "CIL_PING",
      contextKey: `cil:ping:${metadata.messageId}:${metadata.bodyHash}`,
      text: `[CIL-PONG] received from ${metadata.source} messageId=${metadata.messageId}`,
    };
  }

  if (metadata.type !== "CIL_INCIDENT") {
    return null;
  }

  const notice = findHumanNotice(result);
  const correlationId = stringField(payload.correlationId) ?? stringField(notice?.correlationId);
  const worker = stringField(payload.worker);
  const reason = stringField(payload.reason);
  const task = stringField(payload.task);
  const classification = stringField(notice?.operatorClassification);
  const choices = Array.isArray(notice?.choices) ? formatOperatorChoices(notice.choices) : [];

  return {
    type: "CIL_INCIDENT",
    contextKey: `cil:incident:${correlationId ?? metadata.messageId}:${metadata.bodyHash}`,
    text: [
      "[CIL-INCIDENT]",
      `source=${metadata.source}`,
      correlationId ? `correlationId=${correlationId}` : undefined,
      worker ? `worker=${worker}` : undefined,
      reason ? `reason=${reason}` : undefined,
      task ? `task=${task}` : undefined,
      classification ? `classification=${classification}` : undefined,
      choices.length > 0 ? `choices=${choices.join(" ")}` : undefined,
    ]
      .filter(Boolean)
      .join(" "),
  };
}

export function formatImessageDirectVisibleEvent(payload: Record<string, unknown>): {
  body: string;
  contextKey: string;
  messageId: string;
  receivedAt?: string;
  sender: string;
  sessionKey: string;
  timestamp?: string;
} | null {
  const type = stringField(payload.type);
  const sender = stringField(payload.sender);
  const sessionKey = stringField(payload.sessionKey);
  const messageId = stringField(payload.messageId);
  const bodyHash = stringField(payload.bodyHash);
  const body = stringField(payload.body);
  const channel = stringField(payload.channel);
  if (
    type !== "IMESSAGE_DIRECT_MESSAGE" ||
    channel !== "imessage" ||
    !sender ||
    normalizeSender(sender) !== normalizeSender(ALLOWED_IMESSAGE_DIRECT_SENDER) ||
    sessionKey !== IMESSAGE_DIRECT_SESSION_KEY ||
    !messageId ||
    !bodyHash ||
    !body
  ) {
    return null;
  }

  return {
    sessionKey,
    contextKey: `imessage:direct:${messageId}:${bodyHash}`,
    messageId,
    sender,
    body,
    ...(stringField(payload.timestamp) ? { timestamp: stringField(payload.timestamp) } : {}),
    ...(stringField(payload.receivedAt) ? { receivedAt: stringField(payload.receivedAt) } : {}),
  };
}

export async function dispatchImessageDirectMessage(params: {
  cfg: OpenClawConfig;
  log: RuntimeLogger;
  event: NonNullable<ReturnType<typeof formatImessageDirectVisibleEvent>>;
  dispatch?: typeof dispatchInboundMessageWithBufferedDispatcher;
  env?: NodeJS.ProcessEnv;
  publishOutbound?: (payload: ImessageDirectOutboundPayload) => Promise<void>;
  sentOutbound?: Set<string>;
}): Promise<
  | { ok: true; agentRunStarted: boolean; outbound: "disabled" | "published" | "skipped" }
  | { ok: false; reason: string }
> {
  const agentId = "main";
  const replyPipeline = createChannelReplyPipeline({
    cfg: params.cfg,
    agentId,
    channel: "imessage",
    accountId: "default",
  });
  let agentRunStarted = false;
  let outbound: "disabled" | "published" | "skipped" = isImessageDirectOutboundEnabled(params.env)
    ? "skipped"
    : "disabled";
  const ctx = createImessageDirectMessageContext(params.event);
  try {
    const dispatch = params.dispatch ?? dispatchInboundMessageWithBufferedDispatcher;
    const result = await dispatch({
      ctx,
      cfg: params.cfg,
      dispatcherOptions: {
        ...replyPipeline,
        deliver: async (payload, info) => {
          const result = await handleImessageDirectOutboundReply({
            env: params.env,
            event: params.event,
            info,
            log: params.log,
            payload,
            publishOutbound: params.publishOutbound,
            sentOutbound: params.sentOutbound,
          });
          if (result === "published" || outbound !== "published") {
            outbound = result;
          }
        },
        onError: (error, info) => {
          params.log.warn(
            `CIL command subscriber direct iMessage dispatch error session=${params.event.sessionKey} messageId=${params.event.messageId} kind=${info.kind}: ${String(error)}`,
          );
        },
      },
      replyOptions: {
        onAgentRunStart: (runId) => {
          agentRunStarted = true;
          params.log.info(
            `CIL command subscriber direct iMessage agent run requested session=${params.event.sessionKey} messageId=${params.event.messageId} runId=${runId}`,
          );
        },
      },
    });
    params.log.info(
      `CIL command subscriber direct iMessage dispatch completed session=${params.event.sessionKey} messageId=${params.event.messageId} final=${result.counts.final} block=${result.counts.block} tool=${result.counts.tool}`,
    );
    return {
      ok: true,
      agentRunStarted,
      outbound,
    };
  } catch (error) {
    return { ok: false, reason: String(error) };
  }
}

export async function handleImessageDirectOutboundReply(params: {
  env?: NodeJS.ProcessEnv;
  event: NonNullable<ReturnType<typeof formatImessageDirectVisibleEvent>>;
  info: { kind: string };
  log: RuntimeLogger;
  payload: { text?: string };
  publishOutbound?: (payload: ImessageDirectOutboundPayload) => Promise<void>;
  sentOutbound?: Set<string>;
}): Promise<"disabled" | "published" | "skipped"> {
  if (params.info.kind !== "final") {
    params.log.info(
      `CIL command subscriber outbound iMessage skipped session=${params.event.sessionKey} messageId=${params.event.messageId} kind=${params.info.kind} reason=not-final-reply`,
    );
    return "skipped";
  }
  if (!isImessageDirectOutboundEnabled(params.env)) {
    params.log.info(
      `CIL command subscriber outbound iMessage skipped session=${params.event.sessionKey} messageId=${params.event.messageId} kind=${params.info.kind} reason=${CIL_IMESSAGE_OUTBOUND_ENABLED}-not-enabled`,
    );
    return "disabled";
  }
  if (!params.publishOutbound) {
    params.log.warn(
      `CIL command subscriber outbound iMessage skipped session=${params.event.sessionKey} messageId=${params.event.messageId} kind=${params.info.kind} reason=no-outbound-publisher`,
    );
    return "skipped";
  }
  const outboundPayload = createImessageDirectOutboundPayload({
    text: params.payload.text ?? "",
    replyToMessageId: params.event.messageId,
    correlationId: params.event.contextKey,
    session: params.event.sessionKey,
    recipient: params.event.sender,
  });
  if (!outboundPayload) {
    params.log.info(
      `CIL command subscriber outbound iMessage skipped session=${params.event.sessionKey} messageId=${params.event.messageId} kind=${params.info.kind} reason=invalid-or-empty-reply`,
    );
    return "skipped";
  }
  const dedupeKey = createImessageDirectOutboundDedupeKey(outboundPayload);
  const sent = params.sentOutbound ?? outboundMessagePublished;
  if (sent.has(dedupeKey)) {
    params.log.info(
      `CIL command subscriber outbound iMessage deduped session=${params.event.sessionKey} messageId=${params.event.messageId} bodyHash=${outboundPayload.bodyHash}`,
    );
    return "skipped";
  }
  await params.publishOutbound(outboundPayload);
  sent.add(dedupeKey);
  params.log.info(
    `CIL command subscriber outbound iMessage published subject=${IMESSAGE_DIRECT_MESSAGE_SUBJECTS.send} session=${params.event.sessionKey} messageId=${params.event.messageId} bodyHash=${outboundPayload.bodyHash}`,
  );
  return "published";
}

export function createImessageDirectMessageContext(
  event: NonNullable<ReturnType<typeof formatImessageDirectVisibleEvent>>,
): MsgContext {
  const timestamp = event.timestamp ? Date.parse(event.timestamp) : undefined;
  return {
    Body: event.body,
    BodyForAgent: event.body,
    BodyForCommands: event.body,
    RawBody: event.body,
    CommandBody: event.body,
    SessionKey: event.sessionKey,
    Provider: "imessage",
    Surface: "imessage",
    OriginatingChannel: "imessage",
    OriginatingTo: event.sender,
    ExplicitDeliverRoute: true,
    AccountId: "default",
    ChatType: "direct",
    CommandAuthorized: true,
    MessageSid: event.messageId,
    MessageSidFull: event.messageId,
    SenderId: event.sender,
    SenderE164: event.sender,
    SenderName: event.sender,
    SenderUsername: event.sender,
    NativeDirectUserId: event.sender,
    RuntimePolicySessionKey: event.sessionKey,
    ...(Number.isFinite(timestamp) ? { Timestamp: timestamp } : {}),
  };
}

function findHumanNotice(result: AiOperationsHandleResult): Record<string, unknown> | undefined {
  return result.publications
    .map((publication) => publication.payload)
    .find((payload) => isRecord(payload) && typeof payload.operatorClassification === "string");
}

function describeCilHandleResult(result: AiOperationsHandleResult): string | null {
  for (const publication of result.publications) {
    const payload = publication.payload;
    if (!isRecord(payload) || typeof payload.operatorClassification !== "string") {
      continue;
    }
    const choices = Array.isArray(payload.choices) ? formatOperatorChoices(payload.choices) : [];
    return [
      `classification=${payload.operatorClassification}`,
      choices.length > 0 ? `choices=${choices.join(" ")}` : undefined,
      typeof payload.correlationId === "string"
        ? `correlationId=${payload.correlationId}`
        : undefined,
    ]
      .filter(Boolean)
      .join(" ");
  }
  return null;
}

function formatOperatorChoice(value: unknown): string | null {
  if (value === "use-reset") {
    return "RESET";
  }
  if (typeof value !== "string" || value.length === 0) {
    return null;
  }
  return value.toUpperCase();
}

function formatOperatorChoices(values: readonly unknown[]): string[] {
  const formatted = values
    .map(formatOperatorChoice)
    .filter((value): value is string => Boolean(value));
  return [
    ...OPERATOR_CHOICE_DISPLAY_ORDER.filter((choice) => formatted.includes(choice)),
    ...formatted.filter(
      (choice) =>
        !OPERATOR_CHOICE_DISPLAY_ORDER.includes(
          choice as (typeof OPERATOR_CHOICE_DISPLAY_ORDER)[number],
        ),
    ),
  ];
}

function normalizeSender(value: string | undefined): string {
  return (value ?? "").replace(/[\s().-]/g, "").trim();
}
