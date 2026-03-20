import type { NextFunction, Request, Response } from "express";
import { AppError } from "../utils/errors";

function refererToOrigin(referer: string): string | null {
  try {
    const url = new URL(referer);
    return url.origin;
  } catch {
    return null;
  }
}

export function createTrustedOriginGuard(allowedOrigins: string[]) {
  const allowed = new Set(allowedOrigins);

  return (req: Request, _res: Response, next: NextFunction): void => {
    const origin = req.header("origin");

    if (!origin || !allowed.has(origin)) {
      next(new AppError(403, "FORBIDDEN", "Origin not allowed"));
      return;
    }

    const referer = req.header("referer");
    if (referer) {
      const refererOrigin = refererToOrigin(referer);
      if (!refererOrigin || !allowed.has(refererOrigin)) {
        next(new AppError(403, "FORBIDDEN", "Referer not allowed"));
        return;
      }
    }

    next();
  };
}
