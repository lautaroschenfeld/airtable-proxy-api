import type { ApiErrorResponse, ApiSuccessResponse } from "../types/api";

export function createSuccessResponse(
  requestId: string,
  message = "OK",
): ApiSuccessResponse {
  return {
    success: true,
    message,
    record: null,
    records: [],
    returned_count: 0,
    created_count: 0,
    updated_count: 0,
    deleted_count: 0,
    upserted_count: 0,
    created_by_upsert_count: 0,
    updated_by_upsert_count: 0,
    failed_count: 0,
    failed_records: [],
    warnings: [],
    request_id: requestId,
  };
}

export function createErrorResponse(
  requestId: string,
  message: string,
  errorCode: string,
  warnings: string[] = [],
): ApiErrorResponse {
  return {
    success: false,
    message,
    error_code: errorCode,
    warnings,
    request_id: requestId,
  };
}
