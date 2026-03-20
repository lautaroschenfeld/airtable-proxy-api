import type { Logger } from "pino";
import type { NextFunction, Request, Response } from "express";
import { ZodError } from "zod";
import { createErrorResponse } from "../utils/response";
import { AppError, isAppError } from "../utils/errors";

export function notFoundHandler(req: Request, res: Response): void {
  res.status(404).json(
    createErrorResponse(req.requestId, "Route not found", "NOT_FOUND"),
  );
}

export function createErrorHandler(logger: Logger) {
  return (
    error: unknown,
    req: Request,
    res: Response,
    _next: NextFunction,
  ): void => {
    if (res.headersSent) {
      return;
    }

    if (error instanceof ZodError) {
      const message = error.issues[0]?.message ?? "Invalid request body";
      res
        .status(400)
        .json(createErrorResponse(req.requestId, message, "INVALID_BODY"));
      return;
    }

    if (isAppError(error)) {
      res
        .status(error.statusCode)
        .json(
          createErrorResponse(
            req.requestId,
            error.message,
            error.errorCode,
            error.warnings,
          ),
        );
      return;
    }

    logger.error(
      {
        request_id: req.requestId,
        error,
      },
      "Unhandled error",
    );

    const fallback = new AppError(500, "INTERNAL_ERROR", "Internal server error");
    res
      .status(fallback.statusCode)
      .json(createErrorResponse(req.requestId, fallback.message, fallback.errorCode));
  };
}
