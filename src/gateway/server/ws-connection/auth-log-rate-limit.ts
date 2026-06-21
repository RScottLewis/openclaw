export type AuthLogRateLimitDecision = {
  shouldWarn: boolean;
  suppressed: number;
};

export type AuthLogRateLimiterOptions = {
  windowMs?: number;
  now?: () => number;
};

const DEFAULT_WINDOW_MS = 5 * 60 * 1000;

type AuthLogBucket = {
  lastWarnAt: number;
  suppressed: number;
};

export class AuthLogRateLimiter {
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, AuthLogBucket>();

  constructor(options: AuthLogRateLimiterOptions = {}) {
    this.windowMs = Math.max(1, Math.floor(options.windowMs ?? DEFAULT_WINDOW_MS));
    this.now = options.now ?? Date.now;
  }

  register(key: string): AuthLogRateLimitDecision {
    const now = this.now();
    const existing = this.buckets.get(key);
    if (!existing || now - existing.lastWarnAt >= this.windowMs) {
      const suppressed = existing?.suppressed ?? 0;
      this.buckets.set(key, { lastWarnAt: now, suppressed: 0 });
      return { shouldWarn: true, suppressed };
    }
    existing.suppressed += 1;
    return { shouldWarn: false, suppressed: existing.suppressed };
  }
}

export function shouldRateLimitTokenMismatch(reason: string | undefined): boolean {
  return reason === "token_mismatch" || reason?.includes("gateway token mismatch") === true;
}

export function createAuthLogRateLimitKey(parts: {
  reason?: string;
  remoteAddr?: string;
  clientLabel?: string;
  origin?: string;
  host?: string;
  userAgent?: string;
}): string {
  return [
    parts.reason ?? "unknown",
    parts.remoteAddr ?? "unknown",
    parts.clientLabel ?? "unknown",
    parts.origin ?? "unknown",
    parts.host ?? "unknown",
    parts.userAgent ?? "unknown",
  ].join("|");
}
