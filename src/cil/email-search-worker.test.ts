import { describe, expect, it, vi } from "vitest";
import { handleEmailSearchRequest } from "../../scripts/openclaw-cil-codex-email-search-worker.ts";
import { EMAIL_SEARCH_SUBJECTS } from "./email-search.ts";

describe("Codex Gmail email.search worker", () => {
  it("publishes a correlated read-only result for valid requests", async () => {
    const publish = vi.fn();
    const search = vi.fn(async () => [
      {
        date: "2026-06-20",
        from: "sender@example.test",
        subject: "Hello",
        snippet: "Metadata only",
      },
    ]);

    const status = await handleEmailSearchRequest({
      subject: EMAIL_SEARCH_SUBJECTS.request,
      payload: {
        correlationId: "gmail-smoke-001",
        capability: "email.search",
        query: "newer_than:30d",
        maxResults: 3,
        readOnly: true,
        includeBodies: false,
        includeAttachments: false,
        requester: "oc",
      },
      search,
      publish,
    });

    expect(status).toBe("ok");
    expect(search).toHaveBeenCalledWith(
      expect.objectContaining({
        correlationId: "gmail-smoke-001",
        query: "newer_than:30d",
        maxResults: 3,
        readOnly: true,
        includeBodies: false,
        includeAttachments: false,
      }),
    );
    expect(publish).toHaveBeenCalledWith(
      EMAIL_SEARCH_SUBJECTS.result,
      expect.objectContaining({
        correlationId: "gmail-smoke-001",
        status: "ok",
        count: 1,
        sideEffects: "none",
      }),
    );
  });

  it("rejects unsafe requests before calling Gmail", async () => {
    const publish = vi.fn();
    const search = vi.fn();

    const status = await handleEmailSearchRequest({
      subject: EMAIL_SEARCH_SUBJECTS.request,
      payload: {
        correlationId: "gmail-smoke-unsafe",
        capability: "email.search",
        query: "newer_than:30d",
        readOnly: false,
      },
      search,
      publish,
    });

    expect(status).toBe("error");
    expect(search).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledWith(
      EMAIL_SEARCH_SUBJECTS.error,
      expect.objectContaining({
        correlationId: "gmail-smoke-unsafe",
        status: "error",
        errorType: "QUERY_REJECTED",
        sideEffects: "none",
      }),
    );
  });

  it("publishes connector-unavailable failures to the degraded subject", async () => {
    const publish = vi.fn();

    const status = await handleEmailSearchRequest({
      subject: EMAIL_SEARCH_SUBJECTS.request,
      payload: {
        correlationId: "gmail-smoke-missing",
        capability: "email.search",
        query: "newer_than:30d",
        readOnly: true,
      },
      search: async () => {
        throw new Error("GMAIL_CONNECTOR_UNAVAILABLE: no connector command");
      },
      publish,
    });

    expect(status).toBe("error");
    expect(publish).toHaveBeenCalledWith(
      EMAIL_SEARCH_SUBJECTS.degraded,
      expect.objectContaining({
        correlationId: "gmail-smoke-missing",
        status: "error",
        errorType: "GMAIL_CONNECTOR_UNAVAILABLE",
        sideEffects: "none",
      }),
    );
  });

  it("classifies nested Codex usage limits without Gmail side effects", async () => {
    const publish = vi.fn();

    const status = await handleEmailSearchRequest({
      subject: EMAIL_SEARCH_SUBJECTS.request,
      payload: {
        correlationId: "gmail-smoke-rate-limited",
        capability: "email.search",
        query: "newer_than:30d",
        readOnly: true,
      },
      search: async () => {
        throw new Error("ERROR: You've hit your usage limit. try again later.");
      },
      publish,
    });

    expect(status).toBe("error");
    expect(publish).toHaveBeenCalledWith(
      EMAIL_SEARCH_SUBJECTS.error,
      expect.objectContaining({
        correlationId: "gmail-smoke-rate-limited",
        status: "error",
        errorType: "CODEX_RATE_LIMITED",
        sideEffects: "none",
      }),
    );
  });
});
