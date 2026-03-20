const BASE_ID_PATTERN = /^app[a-zA-Z0-9]{14}$/;
const TABLE_ID_PATTERN = /^tbl[a-zA-Z0-9]{14}$/;
const RECORD_ID_PATTERN = /^rec[a-zA-Z0-9]{14}$/;
const FIELD_ID_PATTERN = /^fld[a-zA-Z0-9]{14}$/;
const VIEW_ID_PATTERN = /^viw[a-zA-Z0-9]{14}$/;

export function isBaseId(value: string): boolean {
  return BASE_ID_PATTERN.test(value);
}

export function isTableId(value: string): boolean {
  return TABLE_ID_PATTERN.test(value);
}

export function isRecordId(value: string): boolean {
  return RECORD_ID_PATTERN.test(value);
}

export function isFieldId(value: string): boolean {
  return FIELD_ID_PATTERN.test(value);
}

export function isViewId(value: string): boolean {
  return VIEW_ID_PATTERN.test(value);
}

export function normalizeLookupKey(value: string): string {
  return value.trim().toLowerCase();
}
