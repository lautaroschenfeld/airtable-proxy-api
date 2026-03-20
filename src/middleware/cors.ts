import type { NextFunction, Request, Response } from "express";
import { AppError } from "../utils/errors";

export function createCorsMiddleware(allowedOrigins: string[]) {
  const allowed = new Set(allowedOrigins);

  return (req: Request, res: Response, next: NextFunction): void => {
    const origin = req.header("origin");

    if (origin && allowed.has(origin)) {
      res.header("Access-Control-Allow-Origin", origin);
      res.header("Vary", "Origin");
      res.header("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
      res.header("Access-Control-Allow-Headers", "Content-Type,X-Idempotency-Key");
      res.header("Access-Control-Max-Age", "600");
    }

    if (req.method.toUpperCase() === "OPTIONS") {
      if (!origin || !allowed.has(origin)) {
        next(new AppError(403, "FORBIDDEN", "Origin not allowed"));
        return;
      }

      res.status(204).end();
      return;
    }

    next();
  };
}
