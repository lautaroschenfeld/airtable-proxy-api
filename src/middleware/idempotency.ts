import type { NextFunction, Request, Response } from "express";
import { AppError } from "../utils/errors";
import { hashBody } from "../utils/values";
import {
  type IdempotencyFingerprint,
  type MemoryIdempotencyStore,
} from "../services/idempotency-store";

interface IdempotencyMiddlewareOptions {
  waitMs: number;
  store: MemoryIdempotencyStore;
}

const IDEMPOTENCY_KEY_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function buildFingerprint(req: Request, key: string): IdempotencyFingerprint {
  return {
    key,
    method: req.method.toUpperCase(),
    path: req.baseUrl + req.path,
    bodyHash: hashBody(req.body ?? null),
  };
}

function replayResponse(res: Response, statusCode: number, body: unknown, contentType: string): void {
  res.status(statusCode);
  if (contentType) {
    res.type(contentType);
  }

  if (typeof body === "string" || Buffer.isBuffer(body)) {
    res.send(body);
    return;
  }

  res.json(body);
}

export function createIdempotencyMiddleware(options: IdempotencyMiddlewareOptions) {
  const { store, waitMs } = options;

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const key = req.header("x-idempotency-key");
    if (!key) {
      next();
      return;
    }

    if (!IDEMPOTENCY_KEY_PATTERN.test(key)) {
      next(
        new AppError(
          400,
          "INVALID_BODY",
          "X-Idempotency-Key must be a valid UUID",
        ),
      );
      return;
    }

    const fingerprint = buildFingerprint(req, key);
    const reserveResult = store.reserve(fingerprint);

    if (reserveResult.type === "conflict") {
      next(
        new AppError(
          409,
          "IDEMPOTENCY_KEY_REUSED",
          "Idempotency key was already used with a different request",
        ),
      );
      return;
    }

    if (reserveResult.type === "replay") {
      replayResponse(
        res,
        reserveResult.response.statusCode,
        reserveResult.response.body,
        reserveResult.response.contentType,
      );
      return;
    }

    if (reserveResult.type === "in_progress") {
      const completedResponse = await store.waitForCompletion(fingerprint, waitMs);
      if (completedResponse) {
        replayResponse(
          res,
          completedResponse.statusCode,
          completedResponse.body,
          completedResponse.contentType,
        );
        return;
      }

      next(
        new AppError(
          409,
          "IDEMPOTENCY_IN_PROGRESS",
          "Original request is still in progress",
        ),
      );
      return;
    }

    let capturedBody: unknown;
    let capturedType = "application/json";

    const originalJson = res.json.bind(res);
    const originalSend = res.send.bind(res);

    (res.json as typeof res.json) = (body: unknown): Response => {
      capturedBody = body;
      capturedType = String(res.getHeader("content-type") ?? "application/json");
      return originalJson(body);
    };

    (res.send as typeof res.send) = (body?: unknown): Response => {
      if (capturedBody === undefined) {
        capturedBody = body;
      }
      capturedType = String(
        res.getHeader("content-type") ?? capturedType ?? "application/json",
      );
      return originalSend(body as never);
    };

    res.on("finish", () => {
      store.complete(fingerprint, {
        statusCode: res.statusCode,
        body: capturedBody,
        contentType: capturedType,
      });
    });

    res.on("close", () => {
      if (!res.writableEnded) {
        store.release(fingerprint);
      }
    });

    next();
  };
}
