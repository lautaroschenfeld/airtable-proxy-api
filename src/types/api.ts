export interface NormalizedField {
  field_id: string;
  field_name: string;
  value: unknown;
}

export interface NormalizedRecord {
  record_id: string;
  fields: NormalizedField[];
}

export interface FailedRecord {
  index?: number;
  record_id?: string;
  error_code: string;
  message: string;
}

export interface ApiSuccessResponse {
  success: true;
  message: string;
  record: NormalizedRecord | null;
  records: NormalizedRecord[];
  returned_count: number;
  created_count: number;
  updated_count: number;
  deleted_count: number;
  upserted_count: number;
  created_by_upsert_count: number;
  updated_by_upsert_count: number;
  failed_count: number;
  failed_records: FailedRecord[];
  warnings: string[];
  request_id: string;
}

export interface ApiErrorResponse {
  success: false;
  message: string;
  error_code: string;
  warnings: string[];
  request_id: string;
}

export interface AirtableAttachmentOutput {
  attachment_id: string;
  filename: string;
  content_type: string;
  size: number;
  url: string;
}
