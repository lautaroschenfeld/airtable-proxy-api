import { describe, expect, it } from "vitest";
import { RateLimitQueueManager } from "../src/services/rate-limit-queue";
import { AppError } from "../src/utils/errors";

describe("RateLimitQueueManager", () => {
  it("returns 503 when queue is overloaded", async () => {
    const queue = new RateLimitQueueManager(0, 1);

    let releaseFirst: (() => void) | undefined;
    const first = queue.enqueue("appBase", () =>
      new Promise<string>((resolve) => {
        releaseFirst = () => resolve("done");
      }),
    );

    const second = queue.enqueue("appBase", async () => "second");

    let thrown: unknown;
    try {
      await queue.enqueue("appBase", async () => "third");
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(AppError);
    const appError = thrown as AppError;
    expect(appError.statusCode).toBe(503);
    expect(appError.errorCode).toBe("QUEUE_OVERLOADED");

    releaseFirst?.();
    await first;
    await second;
  });
});
