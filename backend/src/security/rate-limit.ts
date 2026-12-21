interface Bucket {
  count: number;
  resetAt: number;
}

export interface LoginRateLimitConfig {
  ipMax: number;
  emailMax: number;
  windowMs: number;
}

export interface RateLimitCheckResult {
  allowed: boolean;
  reason?: 'IP_LIMIT' | 'EMAIL_LIMIT';
  retryAfterSeconds?: number;
}

export class LoginRateLimiter {
  private readonly ipBuckets = new Map<string, Bucket>();
  private readonly emailBuckets = new Map<string, Bucket>();

  constructor(private readonly config: LoginRateLimitConfig) {}

  private checkBucket(
    map: Map<string, Bucket>,
    key: string,
    max: number,
    now: number,
  ): { allowed: boolean; retryAfterSeconds: number } {
    const existing = map.get(key);
    if (!existing || existing.resetAt <= now) {
      map.set(key, { count: 1, resetAt: now + this.config.windowMs });
      return { allowed: true, retryAfterSeconds: 0 };
    }

    if (existing.count >= max) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
      };
    }

    existing.count += 1;
    return { allowed: true, retryAfterSeconds: 0 };
  }

  consume(ip: string, normalizedEmail: string, now = Date.now()): RateLimitCheckResult {
    const ipResult = this.checkBucket(this.ipBuckets, ip, this.config.ipMax, now);
    if (!ipResult.allowed) {
      return {
        allowed: false,
        reason: 'IP_LIMIT',
        retryAfterSeconds: ipResult.retryAfterSeconds,
      };
    }

    const emailResult = this.checkBucket(
      this.emailBuckets,
      normalizedEmail,
      this.config.emailMax,
      now,
    );
    if (!emailResult.allowed) {
      return {
        allowed: false,
        reason: 'EMAIL_LIMIT',
        retryAfterSeconds: emailResult.retryAfterSeconds,
      };
    }

    return { allowed: true };
  }

  resetEmail(normalizedEmail: string): void {
    this.emailBuckets.delete(normalizedEmail);
  }

  clear(): void {
    this.ipBuckets.clear();
    this.emailBuckets.clear();
  }
}
