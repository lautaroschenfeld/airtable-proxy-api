import { describe, expect, it } from "vitest";
import { MemoryIdempotencyStore } from "../src/services/idempotency-store";

const baseFingerprint = {
  key: "abc-123",
  method: "POST",
  path: "/app/tbl",
  bodyHash: "hash1",
};

describe("MemoryIdempotencyStore", () => {
  it("replays stored response for same fingerprint", () => {
    const store = new MemoryIdempotencyStore(60_000);

    const reserve = store.reserve(baseFingerprint);
    expect(reserve.type).toBe("started");

    store.complete(baseFingerprint, {
      statusCode: 201,
      contentType: "application/json",
      body: { ok: true },
    });

    const replay = store.reserve(baseFingerprint);
    expect(replay.type).toBe("replay");
    if (replay.type === "replay") {
      expect(replay.response.statusCode).toBe(201);
      expect(replay.response.body).toEqual({ ok: true });
    }

    store.close();
  });

  it("detects conflict for reused key with different payload", () => {
    const store = new MemoryIdempotencyStore(60_000);

    const first = store.reserve(baseFingerprint);
    expect(first.type).toBe("started");

    const conflict = store.reserve({
      ...baseFingerprint,
      bodyHash: "other-hash",
    });

    expect(conflict.type).toBe("conflict");
    store.close();
  });
});
