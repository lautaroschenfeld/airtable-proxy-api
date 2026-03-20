export interface AirtableRecord {
  id: string;
  createdTime?: string;
  fields: Record<string, unknown>;
}

export interface AirtableListRecordsResponse {
  records: AirtableRecord[];
  offset?: string;
}

export interface AirtableBatchWriteResponse {
  records: AirtableRecord[];
  createdRecords?: string[];
  updatedRecords?: string[];
}

export interface AirtableDeleteRecord {
  id: string;
  deleted: boolean;
}

export interface AirtableDeleteResponse {
  records: AirtableDeleteRecord[];
}

export interface AirtableBaseListItem {
  id: string;
  name: string;
  permissionLevel?: string;
}

export interface AirtableListBasesResponse {
  bases: AirtableBaseListItem[];
  offset?: string;
}

export interface AirtableFieldSchema {
  id: string;
  name: string;
  type: string;
  description?: string;
  options?: Record<string, unknown>;
}

export interface AirtableViewSchema {
  id: string;
  name: string;
  type?: string;
}

export interface AirtableTableSchema {
  id: string;
  name: string;
  primaryFieldId?: string;
  fields: AirtableFieldSchema[];
  views: AirtableViewSchema[];
}

export interface AirtableBaseSchemaResponse {
  tables: AirtableTableSchema[];
}

export interface ResolvedBase {
  id: string;
  name: string;
}

export interface ResolvedTable {
  id: string;
  name: string;
}

export interface ResolvedField {
  id: string;
  name: string;
  type: string;
}

export interface ResolvedView {
  id: string;
  name: string;
}
