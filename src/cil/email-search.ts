export const EMAIL_SEARCH_SUBJECTS = {
  request: "cil.task.request.email.search",
  result: "cil.task.result.email.search",
  error: "cil.task.error.email.search",
  degraded: "cil.task.result.degraded",
} as const;

export const EMAIL_SEARCH_CAPABILITY = "email.search" as const;
export const EMAIL_SEARCH_SOURCE = "codex-gmail" as const;
export const EMAIL_SEARCH_DEFAULT_MAX_RESULTS = 5;
export const EMAIL_SEARCH_MAX_RESULTS_CAP = 10;
export const EMAIL_SEARCH_SNIPPET_MAX_CHARS = 280;

export type EmailSearchErrorType =
  | "GMAIL_AUTH_MISSING"
  | "GMAIL_CONNECTOR_UNAVAILABLE"
  | "QUERY_REJECTED"
  | "CODEX_RATE_LIMITED"
  | "UNKNOWN";

export type EmailSearchRequest = {
  correlationId: string;
  capability: typeof EMAIL_SEARCH_CAPABILITY;
  query: string;
  maxResults: number;
  readOnly: true;
  includeBodies: false;
  includeAttachments: false;
  requester?: string;
};

export type EmailSearchMessage = {
  date?: string;
  from?: string;
  subject?: string;
  snippet?: string;
};

export type EmailSearchOkResult = {
  correlationId: string;
  capability: typeof EMAIL_SEARCH_CAPABILITY;
  status: "ok";
  source: typeof EMAIL_SEARCH_SOURCE;
  readOnly: true;
  count: number;
  messages: EmailSearchMessage[];
  sideEffects: "none";
};

export type EmailSearchErrorResult = {
  correlationId: string;
  capability: typeof EMAIL_SEARCH_CAPABILITY;
  status: "error";
  errorType: EmailSearchErrorType;
  message: string;
  sideEffects: "none";
};

export type EmailSearchResult = EmailSearchOkResult | EmailSearchErrorResult;

export function normalizeEmailSearchRequest(
  payload: Record<string, unknown>,
):
  | { ok: true; request: EmailSearchRequest }
  | { ok: false; correlationId: string; errorType: EmailSearchErrorType; message: string } {
  const correlationId = stringField(payload.correlationId) ?? "email-search-unknown";
  const capability = stringField(payload.capability);
  if (capability !== EMAIL_SEARCH_CAPABILITY) {
    return {
      ok: false,
      correlationId,
      errorType: "QUERY_REJECTED",
      message: "email.search request capability is required",
    };
  }

  if (payload.readOnly !== true) {
    return {
      ok: false,
      correlationId,
      errorType: "QUERY_REJECTED",
      message: "email.search requires readOnly=true",
    };
  }

  if (payload.includeBodies === true) {
    return {
      ok: false,
      correlationId,
      errorType: "QUERY_REJECTED",
      message: "email.search includeBodies is not allowed",
    };
  }

  if (payload.includeAttachments === true) {
    return {
      ok: false,
      correlationId,
      errorType: "QUERY_REJECTED",
      message: "email.search includeAttachments is not allowed",
    };
  }

  const query = stringField(payload.query);
  if (!query) {
    return {
      ok: false,
      correlationId,
      errorType: "QUERY_REJECTED",
      message: "email.search query is required",
    };
  }

  return {
    ok: true,
    request: {
      correlationId,
      capability: EMAIL_SEARCH_CAPABILITY,
      query,
      maxResults: normalizeMaxResults(payload.maxResults),
      readOnly: true,
      includeBodies: false,
      includeAttachments: false,
      ...(stringField(payload.requester) ? { requester: stringField(payload.requester) } : {}),
    },
  };
}

export function createEmailSearchOkResult(params: {
  correlationId: string;
  messages: readonly EmailSearchMessage[];
}): EmailSearchOkResult {
  const messages = params.messages.slice(0, EMAIL_SEARCH_MAX_RESULTS_CAP).map(sanitizeMessage);
  return {
    correlationId: params.correlationId,
    capability: EMAIL_SEARCH_CAPABILITY,
    status: "ok",
    source: EMAIL_SEARCH_SOURCE,
    readOnly: true,
    count: messages.length,
    messages,
    sideEffects: "none",
  };
}

export function createEmailSearchErrorResult(params: {
  correlationId: string;
  errorType: EmailSearchErrorType;
  message: string;
}): EmailSearchErrorResult {
  return {
    correlationId: params.correlationId,
    capability: EMAIL_SEARCH_CAPABILITY,
    status: "error",
    errorType: params.errorType,
    message: sanitizeErrorMessage(params.message),
    sideEffects: "none",
  };
}

export function formatEmailSearchVisibleEvent(payload: Record<string, unknown>): {
  text: string;
  contextKey: string;
} | null {
  const correlationId = stringField(payload.correlationId);
  const status = stringField(payload.status);
  if (!correlationId || (status !== "ok" && status !== "error")) {
    return null;
  }

  if (status === "error") {
    const errorType = stringField(payload.errorType) ?? "UNKNOWN";
    const message = stringField(payload.message) ?? "email.search failed";
    return {
      contextKey: `email:search:error:${correlationId}:${errorType}`,
      text: `[EMAIL-SEARCH-ERROR] correlationId=${correlationId} errorType=${errorType} message=${message} sideEffects=none`,
    };
  }

  const count = numberField(payload.count) ?? 0;
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  const subjects = messages
    .map((message) => (isRecord(message) ? stringField(message.subject) : undefined))
    .filter((subject): subject is string => Boolean(subject))
    .slice(0, 3);
  return {
    contextKey: `email:search:result:${correlationId}:${count}`,
    text: [
      "[EMAIL-SEARCH-RESULT]",
      `correlationId=${correlationId}`,
      `count=${count}`,
      "sideEffects=none",
      subjects.length > 0 ? `subjects=${subjects.map(quoteSummary).join(" | ")}` : undefined,
    ]
      .filter(Boolean)
      .join(" "),
  };
}

function normalizeMaxResults(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return EMAIL_SEARCH_DEFAULT_MAX_RESULTS;
  }
  return Math.min(Math.floor(value), EMAIL_SEARCH_MAX_RESULTS_CAP);
}

function sanitizeMessage(message: EmailSearchMessage): EmailSearchMessage {
  return {
    ...(message.date ? { date: truncateOneLine(message.date, 80) } : {}),
    ...(message.from ? { from: truncateOneLine(message.from, 160) } : {}),
    ...(message.subject ? { subject: truncateOneLine(message.subject, 180) } : {}),
    ...(message.snippet
      ? { snippet: truncateOneLine(message.snippet, EMAIL_SEARCH_SNIPPET_MAX_CHARS) }
      : {}),
  };
}

function sanitizeErrorMessage(value: string): string {
  return truncateOneLine(value, 240);
}

function truncateOneLine(value: string, maxChars: number): string {
  const oneLine = value.replace(/\s+/g, " ").trim();
  if (oneLine.length <= maxChars) {
    return oneLine;
  }
  return `${oneLine.slice(0, Math.max(0, maxChars - 1))}…`;
}

function quoteSummary(value: string): string {
  return JSON.stringify(truncateOneLine(value, 80));
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function numberField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
