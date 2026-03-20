import type { NextFunction, Request, Response } from "express";
import { ulid } from "ulid";

export function requestIdMiddleware(
  req: Request,
  _res: Response,
  next: NextFunction,
): void {
  req.requestId = `req_${ulid()}`;
  req.retryCount = 0;
  next();
}
