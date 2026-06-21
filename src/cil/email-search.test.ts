import { describe, expect, it } from "vitest";
import {
  EMAIL_SEARCH_SUBJECTS,
  createEmailSearchErrorResult,
  createEmailSearchOkResult,
  formatEmailSearchVisibleEvent,
  normalizeEmailSearchRequest,
} from "./email-search.ts";

describe("CIL email.search contract", () => {
  it("normalizes a valid read-only search request and caps maxResults", () => {
    const normalized = normalizeEmailSearchRequest({
      correlationId: "gmail-smoke-001",
      capability: "email.search",
      query: "newer_than:30d",
      maxResults: 50,
      readOnly: true,
      requester: "oc",
    });

    expect(normalized).toEqual({
      ok: true,
      request: {
        correlationId: "gmail-smoke-001",
        capability: "email.search",
        query: "newer_than:30d",
        maxResults: 10,
        readOnly: true,
        includeBodies: false,
        includeAttachments: false,
        requester: "oc",
      },
    });
  });

  it("rejects non-read-only requests and body or attachment inclusion", () => {
    expect(
      normalizeEmailSearchRequest({
        correlationId: "bad-1",
        capability: "email.search",
        query: "newer_than:30d",
        readOnly: false,
      }),
    ).toMatchObject({ ok: false, errorType: "QUERY_REJECTED" });
    expect(
      normalizeEmailSearchRequest({
        correlationId: "bad-2",
        capability: "email.search",
        query: "newer_than:30d",
        readOnly: true,
        includeBodies: true,
      }),
    ).toMatchObject({ ok: false, errorType: "QUERY_REJECTED" });
    expect(
      normalizeEmailSearchRequest({
        correlationId: "bad-3",
        capability: "email.search",
        query: "newer_than:30d",
        readOnly: true,
        includeAttachments: true,
      }),
    ).toMatchObject({ ok: false, errorType: "QUERY_REJECTED" });
  });

  it("creates read-only no-match and metadata-only results", () => {
    expect(
      createEmailSearchOkResult({
        correlationId: "gmail-smoke-001",
        messages: [],
      }),
    ).toEqual({
      correlationId: "gmail-smoke-001",
      capability: "email.search",
      status: "ok",
      source: "codex-gmail",
      readOnly: true,
      count: 0,
      messages: [],
      sideEffects: "none",
    });

    const result = createEmailSearchOkResult({
      correlationId: "gmail-smoke-002",
      messages: [
        {
          date: "2026-06-20",
          from: "sender@example.test",
          subject: "Subject",
          snippet: "x".repeat(400),
        },
      ],
    });

    expect(result.messages[0]).toEqual({
      date: "2026-06-20",
      from: "sender@example.test",
      subject: "Subject",
      snippet: `${"x".repeat(279)}…`,
    });
    expect(JSON.stringify(result)).not.toContain("attachment");
  });

  it("formats OC-visible result and error events without bodies", () => {
    const visible = formatEmailSearchVisibleEvent(
      createEmailSearchOkResult({
        correlationId: "gmail-smoke-002",
        messages: [{ subject: "Checking account alert", snippet: "private body" }],
      }),
    );

    expect(visible?.contextKey).toBe("email:search:result:gmail-smoke-002:1");
    expect(visible?.text).toContain("[EMAIL-SEARCH-RESULT]");
    expect(visible?.text).toContain("count=1");
    expect(visible?.text).toContain("Checking account alert");
    expect(visible?.text).not.toContain("private body");

    const error = formatEmailSearchVisibleEvent(
      createEmailSearchErrorResult({
        correlationId: "gmail-smoke-003",
        errorType: "GMAIL_CONNECTOR_UNAVAILABLE",
        message: "connector unavailable",
      }),
    );

    expect(error?.text).toContain("[EMAIL-SEARCH-ERROR]");
    expect(error?.text).toContain("GMAIL_CONNECTOR_UNAVAILABLE");
  });

  it("declares the expected request/result subjects", () => {
    expect(EMAIL_SEARCH_SUBJECTS).toEqual({
      request: "cil.task.request.email.search",
      result: "cil.task.result.email.search",
      error: "cil.task.error.email.search",
      degraded: "cil.task.result.degraded",
    });
  });
});
