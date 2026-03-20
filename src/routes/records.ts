import { Router, type NextFunction, type Request, type Response } from "express";
import type {
  AirtableService,
  ColumnOperationResult,
  OperationResult,
} from "../services/airtable-service";
import { createSuccessResponse } from "../utils/response";
import { createIdempotencyMiddleware } from "../middleware/idempotency";
import type { MemoryIdempotencyStore } from "../services/idempotency-store";

function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void>,
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    void Promise.resolve(fn(req, res, next)).catch(next);
  };
}

function sendOperation(res: Response, req: Request, result: OperationResult): void {
  const payload = createSuccessResponse(req.requestId, result.message);
  payload.record = result.record;
  payload.records = result.records;
  payload.returned_count = result.returnedCount;
  payload.created_count = result.createdCount;
  payload.updated_count = result.updatedCount;
  payload.deleted_count = result.deletedCount;
  payload.upserted_count = result.upsertedCount;
  payload.created_by_upsert_count = result.createdByUpsertCount;
  payload.updated_by_upsert_count = result.updatedByUpsertCount;
  payload.failed_count = result.failedRecords.length;
  payload.failed_records = result.failedRecords;
  payload.warnings = result.warnings;

  res.status(result.statusCode).json(payload);
}

function sendColumnOperation(
  res: Response,
  req: Request,
  result: ColumnOperationResult,
): void {
  const payload = createSuccessResponse(req.requestId, result.message);
  payload.returned_count = result.column ? 1 : 0;
  payload.created_count = result.createdCount;
  payload.updated_count = result.updatedCount;
  payload.deleted_count = result.deletedCount;
  payload.warnings = result.warnings;
  (payload as unknown as Record<string, unknown>).column = result.column;

  res.status(result.statusCode).json(payload);
}

export function createRecordsRouter(
  service: AirtableService,
  idempotencyStore: MemoryIdempotencyStore,
  idempotencyWaitMs: number,
): Router {
  const router = Router();
  const idempotency = createIdempotencyMiddleware({
    store: idempotencyStore,
    waitMs: idempotencyWaitMs,
  });

  router.post(
    "/:base/:table/search",
    asyncHandler(async (req, res) => {
      const result = await service.search(
        String(req.params.base),
        String(req.params.table),
        req.body,
      );
      sendOperation(res, req, result);
    }),
  );

  router.post(
    "/:base/:table/columns",
    idempotency,
    asyncHandler(async (req, res) => {
      const result = await service.createColumn(
        String(req.params.base),
        String(req.params.table),
        req.body,
      );
      sendColumnOperation(res, req, result);
    }),
  );

  router.patch(
    "/:base/:table/columns/:column",
    idempotency,
    asyncHandler(async (req, res) => {
      const result = await service.updateColumn(
        String(req.params.base),
        String(req.params.table),
        String(req.params.column),
        req.body,
      );
      sendColumnOperation(res, req, result);
    }),
  );

  router.delete(
    "/:base/:table/columns/:column",
    idempotency,
    asyncHandler(async (req, res) => {
      const result = await service.deleteColumn(
        String(req.params.base),
        String(req.params.table),
        String(req.params.column),
      );
      sendColumnOperation(res, req, result);
    }),
  );

  router.post(
    "/:base/:table/upsert",
    idempotency,
    asyncHandler(async (req, res) => {
      const result = await service.upsert(
        String(req.params.base),
        String(req.params.table),
        req.body,
      );
      sendOperation(res, req, result);
    }),
  );

  router.post(
    "/:base/:table",
    idempotency,
    asyncHandler(async (req, res) => {
      const result = await service.create(
        String(req.params.base),
        String(req.params.table),
        req.body,
      );
      sendOperation(res, req, result);
    }),
  );

  router.patch(
    "/:base/:table",
    idempotency,
    asyncHandler(async (req, res) => {
      const result = await service.patch(
        String(req.params.base),
        String(req.params.table),
        req.body,
      );
      sendOperation(res, req, result);
    }),
  );

  router.delete(
    "/:base/:table",
    idempotency,
    asyncHandler(async (req, res) => {
      const result = await service.remove(
        String(req.params.base),
        String(req.params.table),
        req.body,
      );
      sendOperation(res, req, result);
    }),
  );

  router.get(
    "/:base/:table/:record_id",
    asyncHandler(async (req, res) => {
      const result = await service.getById(
        String(req.params.base),
        String(req.params.table),
        String(req.params.record_id),
      );
      sendOperation(res, req, result);
    }),
  );

  return router;
}
