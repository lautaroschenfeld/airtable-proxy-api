import { Router, type NextFunction, type Request, type Response } from "express";
import { createSuccessResponse } from "../utils/response";
import type { AirtableSchemaCache } from "../services/airtable-schema-cache";

function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void>,
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    void Promise.resolve(fn(req, res, next)).catch(next);
  };
}

export function createSchemaRouter(schemaCache: AirtableSchemaCache): Router {
  const router = Router();

  router.get(
    "/:base/schema",
    asyncHandler(async (req, res) => {
      const schema = await schemaCache.listBaseForResponse(String(req.params.base));
      const payload = createSuccessResponse(req.requestId, "Base schema found");
      payload.returned_count = schema.tables.length;
      (payload as unknown as Record<string, unknown>).base = schema;
      res.status(200).json(payload);
    }),
  );

  router.get(
    "/:base/:table/schema",
    asyncHandler(async (req, res) => {
      const schema = await schemaCache.listTableForResponse(
        String(req.params.base),
        String(req.params.table),
      );
      const payload = createSuccessResponse(req.requestId, "Table schema found");
      payload.returned_count = 1;
      (payload as unknown as Record<string, unknown>).table = schema;
      res.status(200).json(payload);
    }),
  );

  return router;
}
