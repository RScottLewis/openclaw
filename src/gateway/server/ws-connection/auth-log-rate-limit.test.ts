import { describe, expect, it } from "vitest";
import {
  AuthLogRateLimiter,
  createAuthLogRateLimitKey,
  shouldRateLimitTokenMismatch,
} from "./auth-log-rate-limit.ts";

describe("auth log rate limit", () => {
  it("warns once per key in the window and tracks suppressed repeats", () => {
    let now = 1000;
    const limiter = new AuthLogRateLimiter({ windowMs: 5000, now: () => now });
    const key = createAuthLogRateLimitKey({ reason: "token_mismatch", remoteAddr: "127.0.0.1" });

    expect(limiter.register(key)).toEqual({ shouldWarn: true, suppressed: 0 });
    expect(limiter.register(key)).toEqual({ shouldWarn: false, suppressed: 1 });
    expect(limiter.register(key)).toEqual({ shouldWarn: false, suppressed: 2 });
    now += 5000;
    expect(limiter.register(key)).toEqual({ shouldWarn: true, suppressed: 2 });
  });

  it("only targets stale dashboard token mismatch noise", () => {
    expect(shouldRateLimitTokenMismatch("token_mismatch")).toBe(true);
    expect(shouldRateLimitTokenMismatch("unauthorized")).toBe(false);
  });
});
