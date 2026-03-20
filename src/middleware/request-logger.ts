import type { Logger } from "pino";
import type { NextFunction, Request, Response } from "express";

function getItemCount(body: unknown): number {
  if (!body || typeof body !== "object") {
    return 0;
  }

  const payload = body as Record<string, unknown>;

  if (Array.isArray(payload.records)) {
    return payload.records.length;
  }

  if (Array.isArray(payload.record_ids)) {
    return payload.record_ids.length;
  }

  return 0;
}

export function createRequestLogger(logger: Logger) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const start = Date.now();

    res.on("finish", () => {
      const durationMs = Date.now() - start;
      logger.info({
        request_id: req.requestId,
        method: req.method,
        path: req.originalUrl,
        status_code: res.statusCode,
        origin: req.header("origin") ?? null,
        user: null,
        base: req.params.base ?? null,
        table: req.params.table ?? null,
        item_count: getItemCount(req.body),
        duration_ms: durationMs,
        retries: req.retryCount,
      });
    });

    next();
  };
}
