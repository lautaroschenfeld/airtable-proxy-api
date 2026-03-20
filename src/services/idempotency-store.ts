export interface IdempotencyFingerprint {
  key: string;
  method: string;
  path: string;
  bodyHash: string;
}

export interface StoredResponse {
  statusCode: number;
  contentType: string;
  body: unknown;
}

interface IdempotencyEntry {
  fingerprint: IdempotencyFingerprint;
  status: "in_progress" | "completed";
  expiresAt: number;
  response?: StoredResponse;
}

type ReserveResult =
  | { type: "started" }
  | { type: "replay"; response: StoredResponse }
  | { type: "conflict" }
  | { type: "in_progress" };

function sameFingerprint(a: IdempotencyFingerprint, b: IdempotencyFingerprint): boolean {
  return (
    a.key === b.key &&
    a.method === b.method &&
    a.path === b.path &&
    a.bodyHash === b.bodyHash
  );
}

export class MemoryIdempotencyStore {
  private readonly entries = new Map<string, IdempotencyEntry>();
  private readonly ttlMs: number;
  private readonly cleanupTimer: NodeJS.Timeout;

  constructor(ttlMs: number) {
    this.ttlMs = ttlMs;
    this.cleanupTimer = setInterval(() => {
      this.cleanupExpired();
    }, 60_000);
    this.cleanupTimer.unref();
  }

  reserve(fingerprint: IdempotencyFingerprint): ReserveResult {
    const now = Date.now();
    const existing = this.entries.get(fingerprint.key);

    if (existing && existing.expiresAt <= now) {
      this.entries.delete(fingerprint.key);
    }

    const active = this.entries.get(fingerprint.key);
    if (!active) {
      this.entries.set(fingerprint.key, {
        fingerprint,
        status: "in_progress",
        expiresAt: now + this.ttlMs,
      });
      return { type: "started" };
    }

    if (!sameFingerprint(active.fingerprint, fingerprint)) {
      return { type: "conflict" };
    }

    if (active.status === "completed" && active.response) {
      return { type: "replay", response: active.response };
    }

    return { type: "in_progress" };
  }

  async waitForCompletion(
    fingerprint: IdempotencyFingerprint,
    waitMs: number,
  ): Promise<StoredResponse | null> {
    const intervalMs = 100;
    const deadline = Date.now() + waitMs;

    while (Date.now() < deadline) {
      const current = this.entries.get(fingerprint.key);

      if (!current) {
        return null;
      }

      if (!sameFingerprint(current.fingerprint, fingerprint)) {
        return null;
      }

      if (current.status === "completed" && current.response) {
        return current.response;
      }

      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }

    return null;
  }

  complete(fingerprint: IdempotencyFingerprint, response: StoredResponse): void {
    const current = this.entries.get(fingerprint.key);
    if (!current) {
      return;
    }

    if (!sameFingerprint(current.fingerprint, fingerprint)) {
      return;
    }

    this.entries.set(fingerprint.key, {
      fingerprint,
      status: "completed",
      expiresAt: Date.now() + this.ttlMs,
      response: {
        statusCode: response.statusCode,
        contentType: response.contentType,
        body: this.cloneBody(response.body),
      },
    });
  }

  release(fingerprint: IdempotencyFingerprint): void {
    const current = this.entries.get(fingerprint.key);
    if (!current) {
      return;
    }

    if (!sameFingerprint(current.fingerprint, fingerprint)) {
      return;
    }

    if (current.status === "in_progress") {
      this.entries.delete(fingerprint.key);
    }
  }

  private cleanupExpired(): void {
    const now = Date.now();
    for (const [key, entry] of this.entries.entries()) {
      if (entry.expiresAt <= now) {
        this.entries.delete(key);
      }
    }
  }

  private cloneBody(body: unknown): unknown {
    try {
      return structuredClone(body);
    } catch {
      return body;
    }
  }

  close(): void {
    clearInterval(this.cleanupTimer);
  }
}
