import { z } from "zod";
import { AirtableClient } from "./airtable-client";
import { AirtableSchemaCache } from "./airtable-schema-cache";
import { RateLimitQueueManager } from "./rate-limit-queue";
import { AppError } from "../utils/errors";
import { andFormula, containsFormula, exactMatchFormula } from "../utils/fields";
import { isRecordId } from "../utils/ids";
import { sleep } from "../utils/sleep";
import type {
  AirtableBatchWriteResponse,
  AirtableDeleteResponse,
  AirtableFieldSchema,
  AirtableListRecordsResponse,
  AirtableRecord,
  ResolvedField,
} from "../types/airtable";
import type {
  FailedRecord,
  NormalizedField,
  NormalizedRecord,
} from "../types/api";

const CHUNK_SIZE = 10;
const MAX_SCHEMA_DRIFT_RETRIES = 8;
const SCHEMA_DRIFT_RETRY_DELAY_MS = 120;

const searchBodySchema = z
  .object({
    record_id: z.string().optional(),
    field_filters: z.record(z.string(), z.unknown()).optional(),
    field_contains: z.record(z.string(), z.string()).optional(),
    return_fields: z.array(z.string()).optional(),
    max_results: z.number().int().positive().max(1000).optional(),
    sort_by: z.string().optional(),
    sort_direction: z.string().optional(),
    view: z.string().optional(),
  })
  .strict();

const createBodySchema = z
  .object({
    records: z.array(z.record(z.string(), z.unknown())).min(1),
  })
  .strict();

const patchBodySchema = z
  .object({
    records: z
      .array(
        z.object({
          record_id: z.string().min(1),
          updated_fields: z.record(z.string(), z.unknown()),
        }),
      )
      .min(1),
  })
  .strict();

const deleteBodySchema = z
  .object({
    record_ids: z.array(z.string().min(1)).min(1),
  })
  .strict();

const upsertBodySchema = z
  .object({
    match_fields: z.array(z.string()).min(1),
    records: z.array(z.record(z.string(), z.unknown())).min(1),
  })
  .strict();

const createColumnBodySchema = z
  .object({
    name: z.string().trim().min(1),
    type: z.string().trim().min(1),
    description: z.string().optional(),
    options: z.record(z.string(), z.unknown()).optional(),
    if_not_exists: z.boolean().optional(),
  })
  .strict();

const updateColumnBodySchema = z
  .object({
    name: z.string().trim().min(1).optional(),
    description: z.string().optional(),
  })
  .strict()
  .refine(
    (value) => value.name !== undefined || value.description !== undefined,
    "At least one of name or description must be provided",
  );

type AttachmentUpload = {
  fieldId: string;
  base64: string;
  filename: string;
  contentType: string;
};

type TranslateFieldsResult = {
  fields: Record<string, unknown>;
  uploads: AttachmentUpload[];
};

export interface OperationResult {
  statusCode: number;
  message: string;
  record: NormalizedRecord | null;
  records: NormalizedRecord[];
  returnedCount: number;
  createdCount: number;
  updatedCount: number;
  deletedCount: number;
  upsertedCount: number;
  createdByUpsertCount: number;
  updatedByUpsertCount: number;
  failedRecords: FailedRecord[];
  warnings: string[];
}

export interface NormalizedColumn {
  field_id: string;
  field_name: string;
  field_type: string;
  description: string | null;
  options: Record<string, unknown> | null;
}

export interface ColumnOperationResult {
  statusCode: number;
  message: string;
  column: NormalizedColumn | null;
  warnings: string[];
  createdCount: number;
  updatedCount: number;
  deletedCount: number;
}

interface PreparedWriteItem {
  index: number;
  recordId?: string;
  sourceFields: Record<string, unknown>;
  fields: Record<string, unknown>;
  uploads: AttachmentUpload[];
  matchValues?: unknown[];
}

function emptyResult(message: string, statusCode = 200): OperationResult {
  return {
    statusCode,
    message,
    record: null,
    records: [],
    returnedCount: 0,
    createdCount: 0,
    updatedCount: 0,
    deletedCount: 0,
    upsertedCount: 0,
    createdByUpsertCount: 0,
    updatedByUpsertCount: 0,
    failedRecords: [],
    warnings: [],
  };
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function airtablePath(baseId: string, tableIdOrName: string, suffix?: string): string {
  const base = encodeURIComponent(baseId);
  const table = encodeURIComponent(tableIdOrName);
  if (suffix) {
    return `/v0/${base}/${table}/${suffix}`;
  }
  return `/v0/${base}/${table}`;
}

function airtableMetaFieldsPath(baseId: string, tableId: string, fieldId?: string): string {
  const base = encodeURIComponent(baseId);
  const table = encodeURIComponent(tableId);
  if (fieldId) {
    return `/v0/meta/bases/${base}/tables/${table}/fields/${encodeURIComponent(fieldId)}`;
  }

  return `/v0/meta/bases/${base}/tables/${table}/fields`;
}

function extractAttachmentOutput(value: unknown): unknown {
  if (!Array.isArray(value)) {
    return value;
  }

  return value.map((item) => {
    if (!item || typeof item !== "object") {
      return item;
    }

    const attachment = item as Record<string, unknown>;
    if (!attachment.id || !attachment.url) {
      return item;
    }

    return {
      attachment_id: String(attachment.id),
      filename: String(attachment.filename ?? ""),
      content_type: String(attachment.type ?? ""),
      size: Number(attachment.size ?? 0),
      url: String(attachment.url ?? ""),
    };
  });
}

function isMatchValueMissing(value: unknown): boolean {
  if (value === null || value === undefined) {
    return true;
  }

  if (typeof value === "string" && value.trim() === "") {
    return true;
  }

  return false;
}

const UPSERT_MATCH_ALLOWLIST = new Set<string>([
  "singleLineText",
  "multilineText",
  "richText",
  "email",
  "url",
  "phoneNumber",
  "number",
  "currency",
  "percent",
  "singleSelect",
  "date",
  "dateTime",
]);

export class AirtableService {
  constructor(
    private readonly client: AirtableClient,
    private readonly schemaCache: AirtableSchemaCache,
    private readonly queue: RateLimitQueueManager,
  ) {}

  async search(baseInput: string, tableInput: string, bodyInput: unknown): Promise<OperationResult> {
    const body = searchBodySchema.parse(bodyInput);
    const result = emptyResult("OK");

    const base = await this.schemaCache.resolveBase(baseInput);
    const table = await this.schemaCache.resolveTable(base.id, tableInput);
    const schema = await this.schemaCache.getBaseSchema(base.id);
    const tableSchema = schema.tableById.get(table.id);

    if (!tableSchema) {
      throw new AppError(404, "TABLE_NOT_FOUND", `Table not found: ${tableInput}`);
    }

    if (body.record_id) {
      const single = await this.getRecord(base.id, table.id, body.record_id, body.return_fields);
      result.message = "Record found";
      result.record = single;
      result.records = [single];
      result.returnedCount = 1;
      return result;
    }

    if (
      body.sort_direction &&
      body.sort_direction !== "asc" &&
      body.sort_direction !== "desc"
    ) {
      throw new AppError(400, "INVALID_SORT_DIRECTION", "sort_direction must be asc or desc");
    }

    const resolveReturnFields = async (forceRefresh = false): Promise<ResolvedField[] | undefined> => {
      if (!body.return_fields || body.return_fields.length === 0) {
        return undefined;
      }

      const resolved: ResolvedField[] = [];
      for (const fieldInput of body.return_fields) {
        resolved.push(
          await this.schemaCache.resolveField(base.id, table.id, fieldInput, forceRefresh),
        );
      }
      return resolved;
    };

    const buildFilterByFormula = async (forceRefresh = false): Promise<string | undefined> => {
      const formulas: string[] = [];

      if (body.field_filters) {
        for (const [inputField, filterValue] of Object.entries(body.field_filters)) {
          const field = await this.schemaCache.resolveField(
            base.id,
            table.id,
            inputField,
            forceRefresh,
          );
          formulas.push(exactMatchFormula(field.name, filterValue));
        }
      }

      if (body.field_contains) {
        for (const [inputField, containsValue] of Object.entries(body.field_contains)) {
          const field = await this.schemaCache.resolveField(
            base.id,
            table.id,
            inputField,
            forceRefresh,
          );
          formulas.push(containsFormula(field.name, containsValue));
        }
      }

      return andFormula(formulas);
    };

    const buildQuery = async (
      offsetValue: string | undefined,
      forceRefresh = false,
    ): Promise<{
      query: Record<string, string | number | boolean | string[]>;
      returnFields: ResolvedField[] | undefined;
    }> => {
      const query: Record<string, string | number | boolean | string[]> = {
        pageSize: Math.min(100, maxResults - collected.length),
      };

      if (offsetValue) {
        query.offset = offsetValue;
      }

      const filterByFormula = await buildFilterByFormula(forceRefresh);
      if (filterByFormula) {
        query.filterByFormula = filterByFormula;
      }

      if (body.sort_by) {
        const sortField = await this.schemaCache.resolveField(
          base.id,
          table.id,
          body.sort_by,
          forceRefresh,
        );
        query["sort[0][field]"] = sortField.name;
        query["sort[0][direction]"] = body.sort_direction ?? "asc";
      }

      if (body.view) {
        const view = await this.schemaCache.resolveView(
          base.id,
          table.id,
          body.view,
          forceRefresh,
        );
        query.view = view.id;
      }

      const resolvedReturnFields = await resolveReturnFields(forceRefresh);
      if (resolvedReturnFields && resolvedReturnFields.length > 0) {
        query["fields[]"] = resolvedReturnFields.map((field) => field.name);
      }

      return { query, returnFields: resolvedReturnFields };
    };

    const maxResults = body.max_results ?? 100;
    let offset: string | undefined;
    const collected: AirtableRecord[] = [];
    let returnFields = await resolveReturnFields();

    do {
      let queryBuild = await buildQuery(offset);
      let page: AirtableListRecordsResponse | null = null;
      let lastSearchError: unknown = null;

      for (let attempt = 0; attempt < MAX_SCHEMA_DRIFT_RETRIES; attempt += 1) {
        try {
          if (attempt > 0) {
            queryBuild = await buildQuery(offset, true);
          }

          page = await this.client.request<AirtableListRecordsResponse>(
            "GET",
            airtablePath(base.id, table.id),
            { query: queryBuild.query },
          );
          break;
        } catch (error) {
          if (!this.isSchemaDriftSearchError(error)) {
            throw error;
          }

          lastSearchError = error;
          if (attempt < MAX_SCHEMA_DRIFT_RETRIES - 1) {
            await sleep(SCHEMA_DRIFT_RETRY_DELAY_MS);
          }
        }
      }

      if (!page) {
        throw lastSearchError instanceof Error
          ? lastSearchError
          : new AppError(422, "INVALID_FILTER_BY_FORMULA", "Unable to stabilize search formula");
      }

      collected.push(...page.records);
      offset = page.offset;
      returnFields = queryBuild.returnFields;
    } while (offset && collected.length < maxResults);

    const sliced = collected.slice(0, maxResults);
    result.records = sliced.map((record) =>
      this.normalizeRecord(record, tableSchema.fields, returnFields),
    );
    result.returnedCount = result.records.length;
    result.message = "Records found";

    return result;
  }

  async getById(baseInput: string, tableInput: string, recordId: string): Promise<OperationResult> {
    const base = await this.schemaCache.resolveBase(baseInput);
    const table = await this.schemaCache.resolveTable(base.id, tableInput);
    const result = emptyResult("Record found");
    result.record = await this.getRecord(base.id, table.id, recordId);
    result.records = result.record ? [result.record] : [];
    result.returnedCount = result.records.length;
    return result;
  }

  async createColumn(
    baseInput: string,
    tableInput: string,
    bodyInput: unknown,
  ): Promise<ColumnOperationResult> {
    const body = createColumnBodySchema.parse(bodyInput);
    const base = await this.schemaCache.resolveBase(baseInput);
    const table = await this.schemaCache.resolveTable(base.id, tableInput);

    if (body.if_not_exists) {
      const existing = await this.findFieldIfExists(base.id, table.id, body.name);
      if (existing) {
        const existingSchema = await this.getFieldSchema(base.id, table.id, existing.id);
        return {
          statusCode: 200,
          message: "Column already exists",
          column: existingSchema
            ? this.normalizeColumn(existingSchema)
            : this.normalizeColumnFromResolved(existing),
          warnings: ["if_not_exists enabled: existing column reused"],
          createdCount: 0,
          updatedCount: 0,
          deletedCount: 0,
        };
      }
    }

    const payload: Record<string, unknown> = {
      name: body.name,
      type: body.type,
    };

    if (body.description !== undefined) {
      payload.description = body.description;
    }

    if (body.options !== undefined) {
      payload.options = body.options;
    }

    const created = await this.queue.enqueue(base.id, () =>
      this.client.request<AirtableFieldSchema>(
        "POST",
        airtableMetaFieldsPath(base.id, table.id),
        { body: payload },
      ),
    );

    await this.refreshSchemaAfterMutation(base.id);

    return {
      statusCode: 201,
      message: "Column created",
      column: this.normalizeColumn(created),
      warnings: [],
      createdCount: 1,
      updatedCount: 0,
      deletedCount: 0,
    };
  }

  async updateColumn(
    baseInput: string,
    tableInput: string,
    columnInput: string,
    bodyInput: unknown,
  ): Promise<ColumnOperationResult> {
    const body = updateColumnBodySchema.parse(bodyInput);
    const base = await this.schemaCache.resolveBase(baseInput);
    const table = await this.schemaCache.resolveTable(base.id, tableInput);
    const column = await this.schemaCache.resolveField(base.id, table.id, columnInput);
    const columnSchema = await this.getFieldSchema(base.id, table.id, column.id);

    const payload: Record<string, unknown> = {};
    if (body.name !== undefined) {
      payload.name = body.name;
    }

    if (body.description !== undefined) {
      payload.description = body.description;
    }

    const updated = await this.queue.enqueue(base.id, () =>
      this.client.request<AirtableFieldSchema>(
        "PATCH",
        airtableMetaFieldsPath(base.id, table.id, column.id),
        { body: payload },
      ),
    );

    await this.refreshSchemaAfterMutation(base.id);

    return {
      statusCode: 200,
      message: "Column updated",
      column: this.normalizeColumn(updated),
      warnings: [],
      createdCount: 0,
      updatedCount: 1,
      deletedCount: 0,
    };
  }

  async deleteColumn(
    baseInput: string,
    tableInput: string,
    columnInput: string,
  ): Promise<ColumnOperationResult> {
    const base = await this.schemaCache.resolveBase(baseInput);
    const table = await this.schemaCache.resolveTable(base.id, tableInput);
    const column = await this.schemaCache.resolveField(base.id, table.id, columnInput);
    const columnSchema = await this.getFieldSchema(base.id, table.id, column.id);

    try {
      await this.queue.enqueue(base.id, () =>
        this.client.request<unknown>(
          "DELETE",
          airtableMetaFieldsPath(base.id, table.id, column.id),
        ),
      );
    } catch (error) {
      if (error instanceof AppError && error.statusCode === 404) {
        const stillExists = await this.isFieldStillPresent(base.id, table.id, column.id);
        if (stillExists) {
          throw new AppError(
            501,
            "COLUMN_DELETE_NOT_SUPPORTED",
            "Airtable Web API does not currently support deleting columns",
          );
        }

        throw new AppError(404, "FIELD_NOT_FOUND", `Field not found: ${columnInput}`);
      }

      throw error;
    }

    await this.refreshSchemaAfterMutation(base.id);

    return {
      statusCode: 200,
      message: "Column deleted",
      column: columnSchema
        ? this.normalizeColumn(columnSchema)
        : this.normalizeColumnFromResolved(column),
      warnings: [],
      createdCount: 0,
      updatedCount: 0,
      deletedCount: 1,
    };
  }

  async create(baseInput: string, tableInput: string, bodyInput: unknown): Promise<OperationResult> {
    const body = createBodySchema.parse(bodyInput);
    const result = emptyResult("Records created", 201);

    const base = await this.schemaCache.resolveBase(baseInput);
    const table = await this.schemaCache.resolveTable(base.id, tableInput);
    const schema = await this.schemaCache.getBaseSchema(base.id);
    const tableSchema = schema.tableById.get(table.id);

    if (!tableSchema) {
      throw new AppError(404, "TABLE_NOT_FOUND", `Table not found: ${tableInput}`);
    }

    const prepared: PreparedWriteItem[] = [];

    for (const [index, source] of body.records.entries()) {
      try {
        const translated = await this.translateFields(base.id, table.id, source, "create");
        prepared.push({
          index,
          sourceFields: source,
          fields: translated.fields,
          uploads: translated.uploads,
        });
      } catch (error) {
        result.failedRecords.push(this.toFailedRecord(error, index));
      }
    }

    for (const chunk of chunkArray(prepared, CHUNK_SIZE)) {
      let workingChunk = chunk;
      let response: AirtableBatchWriteResponse | null = null;
      try {
        response = await this.sendCreateChunk(base.id, table.id, workingChunk);
      } catch (error) {
        if (this.isQueueOverloadError(error)) {
          throw error;
        }

        if (this.isSchemaDriftWriteError(error)) {
          const retryResult = await this.retrySchemaDriftWrite(
            base.id,
            table.id,
            chunk,
            "create",
            undefined,
            (baseId, tableId, retryChunk) => this.sendCreateChunk(baseId, tableId, retryChunk),
          );
          workingChunk = retryResult.chunk;
          response = retryResult.response;

          if (!response) {
            for (const item of chunk) {
              result.failedRecords.push(this.toFailedRecord(retryResult.error, item.index));
            }
            continue;
          }
        } else {
          for (const item of chunk) {
            result.failedRecords.push(this.toFailedRecord(error, item.index));
          }
          continue;
        }
      }

      if (!response) {
        continue;
      }

      const normalized = response.records.map((record) =>
        this.normalizeRecord(record, tableSchema.fields),
      );

      result.records.push(...normalized);
      result.createdCount += normalized.length;

      for (let i = 0; i < response.records.length; i += 1) {
        const current = workingChunk[i];
        const createdRecord = response.records[i];
        if (current && createdRecord && current.uploads.length > 0) {
          await this.processAttachmentUploads(
            base.id,
            createdRecord.id,
            current.uploads,
            result,
            current.index,
          );
        }
      }
    }

    return this.finalizeResult(result);
  }

  async patch(baseInput: string, tableInput: string, bodyInput: unknown): Promise<OperationResult> {
    const body = patchBodySchema.parse(bodyInput);
    const result = emptyResult("Records updated");

    const base = await this.schemaCache.resolveBase(baseInput);
    const table = await this.schemaCache.resolveTable(base.id, tableInput);
    const schema = await this.schemaCache.getBaseSchema(base.id);
    const tableSchema = schema.tableById.get(table.id);

    if (!tableSchema) {
      throw new AppError(404, "TABLE_NOT_FOUND", `Table not found: ${tableInput}`);
    }

    const prepared: PreparedWriteItem[] = [];

    for (const [index, source] of body.records.entries()) {
      if (!isRecordId(source.record_id)) {
        result.failedRecords.push({
          index,
          record_id: source.record_id,
          error_code: "INVALID_BODY",
          message: "record_id is invalid",
        });
        continue;
      }

      try {
        const translated = await this.translateFields(
          base.id,
          table.id,
          source.updated_fields,
          "update",
        );
        prepared.push({
          index,
          recordId: source.record_id,
          sourceFields: source.updated_fields,
          fields: translated.fields,
          uploads: translated.uploads,
        });
      } catch (error) {
        result.failedRecords.push(this.toFailedRecord(error, index, source.record_id));
      }
    }

    for (const chunk of chunkArray(prepared, CHUNK_SIZE)) {
      let workingChunk = chunk;
      let response: AirtableBatchWriteResponse | null = null;
      try {
        response = await this.sendPatchChunk(base.id, table.id, workingChunk);
      } catch (error) {
        if (this.isQueueOverloadError(error)) {
          throw error;
        }

        if (this.isSchemaDriftWriteError(error)) {
          const retryResult = await this.retrySchemaDriftWrite(
            base.id,
            table.id,
            chunk,
            "update",
            undefined,
            (baseId, tableId, retryChunk) => this.sendPatchChunk(baseId, tableId, retryChunk),
          );
          workingChunk = retryResult.chunk;
          response = retryResult.response;

          if (!response) {
            for (const item of chunk) {
              result.failedRecords.push(this.toFailedRecord(retryResult.error, item.index, item.recordId));
            }
            continue;
          }
        } else {
          for (const item of chunk) {
            result.failedRecords.push(this.toFailedRecord(error, item.index, item.recordId));
          }
          continue;
        }
      }

      if (!response) {
        continue;
      }

      const normalized = response.records.map((record) =>
        this.normalizeRecord(record, tableSchema.fields),
      );

      result.records.push(...normalized);
      result.updatedCount += normalized.length;

      for (let i = 0; i < response.records.length; i += 1) {
        const current = workingChunk[i];
        const updatedRecord = response.records[i];
        if (current && updatedRecord && current.uploads.length > 0) {
          await this.processAttachmentUploads(
            base.id,
            updatedRecord.id,
            current.uploads,
            result,
            current.index,
          );
        }
      }
    }

    return this.finalizeResult(result);
  }

  async remove(baseInput: string, tableInput: string, bodyInput: unknown): Promise<OperationResult> {
    const body = deleteBodySchema.parse(bodyInput);
    const result = emptyResult("Records deleted");

    const base = await this.schemaCache.resolveBase(baseInput);
    const table = await this.schemaCache.resolveTable(base.id, tableInput);

    const validIds: string[] = [];
    body.record_ids.forEach((recordId, index) => {
      if (!isRecordId(recordId)) {
        result.failedRecords.push({
          index,
          record_id: recordId,
          error_code: "INVALID_BODY",
          message: "record_id is invalid",
        });
        return;
      }

      validIds.push(recordId);
    });

    for (const chunk of chunkArray(validIds, CHUNK_SIZE)) {
      try {
        const response = await this.queue.enqueue(base.id, () =>
          this.client.request<AirtableDeleteResponse>(
            "DELETE",
            airtablePath(base.id, table.id),
            {
              query: {
                "records[]": chunk,
              },
            },
          ),
        );

        result.deletedCount += response.records.length;
      } catch (error) {
        if (this.isQueueOverloadError(error)) {
          throw error;
        }

        for (const recordId of chunk) {
          result.failedRecords.push(this.toFailedRecord(error, undefined, recordId));
        }
      }
    }

    return this.finalizeResult(result);
  }

  async upsert(baseInput: string, tableInput: string, bodyInput: unknown): Promise<OperationResult> {
    const body = upsertBodySchema.parse(bodyInput);
    const result = emptyResult("Upsert finished");

    const base = await this.schemaCache.resolveBase(baseInput);
    const table = await this.schemaCache.resolveTable(base.id, tableInput);
    const schema = await this.schemaCache.getBaseSchema(base.id);
    const tableSchema = schema.tableById.get(table.id);

    if (!tableSchema) {
      throw new AppError(404, "TABLE_NOT_FOUND", `Table not found: ${tableInput}`);
    }

    const matchFields = await Promise.all(
      body.match_fields.map((fieldInput) =>
        this.schemaCache.resolveField(base.id, table.id, fieldInput),
      ),
    );

    for (const field of matchFields) {
      if (!UPSERT_MATCH_ALLOWLIST.has(field.type)) {
        throw new AppError(
          400,
          "UPSERT_INVALID_MATCH_FIELD_TYPE",
          `Invalid match field type for ${field.name}: ${field.type}`,
        );
      }
    }

    const prepared: PreparedWriteItem[] = [];

    for (const [index, source] of body.records.entries()) {
      const missing = matchFields.find((field) => isMatchValueMissing(source[field.name] ?? source[field.id]));
      if (missing) {
        result.failedRecords.push({
          index,
          error_code: "UPSERT_MATCH_FIELD_VALUE_REQUIRED",
          message: `Missing match field value: ${missing.name}`,
        });
        continue;
      }

      try {
        const translated = await this.translateFields(base.id, table.id, source, "update");
        prepared.push({
          index,
          sourceFields: source,
          fields: translated.fields,
          uploads: translated.uploads,
          matchValues: matchFields.map((field) => translated.fields[field.name]),
        });
      } catch (error) {
        result.failedRecords.push(this.toFailedRecord(error, index));
      }
    }

    for (const chunk of chunkArray(prepared, CHUNK_SIZE)) {
      const nativeHandled = await this.tryNativeUpsert(
        base.id,
        table.id,
        tableSchema.fields,
        matchFields,
        chunk,
        result,
      );

      if (!nativeHandled) {
        await this.manualUpsert(base.id, table.id, tableSchema.fields, matchFields, chunk, result);
      }
    }

    return this.finalizeResult(result);
  }

  private async sendCreateChunk(
    baseId: string,
    tableId: string,
    chunk: PreparedWriteItem[],
  ): Promise<AirtableBatchWriteResponse> {
    return this.queue.enqueue(baseId, async () => {
      const currentChunk = await this.rebuildWriteChunk(
        baseId,
        tableId,
        chunk,
        "create",
        undefined,
        true,
      );
      const payload = {
        records: currentChunk.map((item) => ({ fields: item.fields })),
      };

      return this.client.request<AirtableBatchWriteResponse>(
        "POST",
        airtablePath(baseId, tableId),
        {
          body: payload,
        },
      );
    });
  }

  private async sendPatchChunk(
    baseId: string,
    tableId: string,
    chunk: PreparedWriteItem[],
  ): Promise<AirtableBatchWriteResponse> {
    return this.queue.enqueue(baseId, async () => {
      const currentChunk = await this.rebuildWriteChunk(
        baseId,
        tableId,
        chunk,
        "update",
        undefined,
        true,
      );
      const payload = {
        records: currentChunk.map((item) => ({
          id: item.recordId,
          fields: item.fields,
        })),
      };

      return this.client.request<AirtableBatchWriteResponse>(
        "PATCH",
        airtablePath(baseId, tableId),
        {
          body: payload,
        },
      );
    });
  }

  private isSchemaDriftWriteError(error: unknown): boolean {
    if (!(error instanceof AppError)) {
      return false;
    }

    if (error.errorCode === "UNKNOWN_FIELD_NAME" || error.errorCode === "FIELD_NOT_FOUND") {
      return true;
    }

    return /unknown field name|field not found/i.test(error.message);
  }

  private isSchemaDriftSearchError(error: unknown): boolean {
    if (!(error instanceof AppError)) {
      return false;
    }

    if (error.errorCode === "INVALID_FILTER_BY_FORMULA" || error.statusCode === 422) {
      return /unknown field|invalid formula|filter/i.test(error.message);
    }

    return false;
  }

  private isQueueOverloadError(error: unknown): boolean {
    return error instanceof AppError && error.errorCode === "QUEUE_OVERLOADED";
  }

  private async retrySchemaDriftWrite(
    baseId: string,
    tableId: string,
    originalChunk: PreparedWriteItem[],
    mode: "create" | "update",
    matchFields: ResolvedField[] | undefined,
    send: (
      baseId: string,
      tableId: string,
      chunk: PreparedWriteItem[],
    ) => Promise<AirtableBatchWriteResponse>,
  ): Promise<{
    chunk: PreparedWriteItem[];
    response: AirtableBatchWriteResponse | null;
    error: unknown;
  }> {
    let lastError: unknown = new AppError(500, "AIRTABLE_ERROR", "Schema drift retry exhausted");
    let workingChunk = originalChunk;

    for (let attempt = 0; attempt < MAX_SCHEMA_DRIFT_RETRIES; attempt += 1) {
      try {
        workingChunk = await this.rebuildWriteChunk(baseId, tableId, originalChunk, mode, matchFields);
        const response = await send(baseId, tableId, workingChunk);
        return { chunk: workingChunk, response, error: lastError };
      } catch (error) {
        if (this.isQueueOverloadError(error)) {
          throw error;
        }

        lastError = error;
        if (!this.isSchemaDriftWriteError(error)) {
          break;
        }

        if (attempt < MAX_SCHEMA_DRIFT_RETRIES - 1) {
          await sleep(SCHEMA_DRIFT_RETRY_DELAY_MS);
        }
      }
    }

    return { chunk: originalChunk, response: null, error: lastError };
  }

  private async rebuildWriteChunk(
    baseId: string,
    tableId: string,
    chunk: PreparedWriteItem[],
    mode: "create" | "update",
    matchFields?: ResolvedField[],
    forceRefreshSchema = true,
  ): Promise<PreparedWriteItem[]> {
    if (forceRefreshSchema) {
      await this.schemaCache.getBaseSchema(baseId, true);
    }

    const refreshedMatchFields = matchFields
      ? await Promise.all(
          matchFields.map((field) => this.schemaCache.resolveField(baseId, tableId, field.id)),
        )
      : undefined;

    return Promise.all(
      chunk.map(async (item) => {
        const translated = await this.translateFields(
          baseId,
          tableId,
          item.sourceFields,
          mode,
        );

        return {
          ...item,
          fields: translated.fields,
          uploads: translated.uploads,
          matchValues: refreshedMatchFields
            ? refreshedMatchFields.map((field) => translated.fields[field.name])
            : item.matchValues,
        };
      }),
    );
  }

  private async tryNativeUpsert(
    baseId: string,
    tableId: string,
    tableFields: ResolvedField[] | { id: string; name: string; type: string }[],
    matchFields: ResolvedField[],
    chunk: PreparedWriteItem[],
    result: OperationResult,
  ): Promise<boolean> {
    let workingChunk = chunk;
    let workingMatchFields = matchFields;

    const sendNative = async (forceRefreshSchema = false): Promise<AirtableBatchWriteResponse> =>
      this.queue.enqueue(baseId, async () => {
        if (forceRefreshSchema) {
          await this.schemaCache.getBaseSchema(baseId, true);
        }

        workingMatchFields = await Promise.all(
          matchFields.map((field) =>
            this.schemaCache.resolveField(baseId, tableId, field.id, forceRefreshSchema),
          ),
        );

        workingChunk = await this.rebuildWriteChunk(
          baseId,
          tableId,
          chunk,
          "update",
          workingMatchFields,
          forceRefreshSchema,
        );

        return this.client.request<AirtableBatchWriteResponse>(
          "POST",
          airtablePath(baseId, tableId),
          {
            body: {
              performUpsert: {
                fieldsToMergeOn: workingMatchFields.map((field) => field.name),
              },
              records: workingChunk.map((item) => ({ fields: item.fields })),
            },
          },
        );
      });

    let response: AirtableBatchWriteResponse | null = null;
    try {
      response = await sendNative();
    } catch (error) {
      if (this.isQueueOverloadError(error)) {
        throw error;
      }

      if (error instanceof AppError && error.statusCode === 429) {
        for (const item of chunk) {
          result.failedRecords.push(this.toFailedRecord(error, item.index));
        }
        return true;
      }

      if (this.isSchemaDriftWriteError(error)) {
        let recovered = false;

        for (let attempt = 0; attempt < MAX_SCHEMA_DRIFT_RETRIES; attempt += 1) {
          try {
            response = await sendNative(true);
            recovered = true;
            break;
          } catch (retryError) {
            if (this.isQueueOverloadError(retryError)) {
              throw retryError;
            }

            if (retryError instanceof AppError && retryError.statusCode === 429) {
              for (const item of chunk) {
                result.failedRecords.push(this.toFailedRecord(retryError, item.index));
              }
              return true;
            }

            if (!this.isSchemaDriftWriteError(retryError)) {
              break;
            }

            if (attempt < MAX_SCHEMA_DRIFT_RETRIES - 1) {
              await sleep(SCHEMA_DRIFT_RETRY_DELAY_MS);
            }
          }
        }

        if (!recovered) {
          return false;
        }
      } else {
        return false;
      }
    }

    if (!response || !response.records || response.records.length === 0) {
      return false;
    }

    const createdIds = new Set(response.createdRecords ?? []);
    const updatedIds = new Set(response.updatedRecords ?? []);

    if (createdIds.size === 0 && updatedIds.size === 0) {
      return false;
    }

    const normalized = response.records.map((record) =>
      this.normalizeRecord(record, tableFields as ResolvedField[]),
    );
    result.records.push(...normalized);

    for (const record of response.records) {
      if (createdIds.has(record.id)) {
        result.createdByUpsertCount += 1;
      }

      if (updatedIds.has(record.id)) {
        result.updatedByUpsertCount += 1;
      }
    }

    result.upsertedCount += response.records.length;

    for (let i = 0; i < response.records.length; i += 1) {
      const source = workingChunk[i];
      const upserted = response.records[i];
      if (source && upserted && source.uploads.length > 0) {
        await this.processAttachmentUploads(baseId, upserted.id, source.uploads, result, source.index);
      }
    }

    return true;
  }

  private async manualUpsert(
    baseId: string,
    tableId: string,
    tableFields: ResolvedField[] | { id: string; name: string; type: string }[],
    matchFields: ResolvedField[],
    chunk: PreparedWriteItem[],
    result: OperationResult,
  ): Promise<void> {
    type ManualUpsertOutcome =
      | { kind: "multiple" }
      | {
          kind: "created" | "updated";
          record: AirtableRecord;
          recordId: string;
          uploads: AttachmentUpload[];
        };

    for (const sourceItem of chunk) {
      let completed = false;
      let lastError: unknown = null;

      for (let attempt = 0; attempt < MAX_SCHEMA_DRIFT_RETRIES; attempt += 1) {
        const forceRefresh = attempt > 0;

        try {
          const outcome = await this.queue.enqueue<ManualUpsertOutcome>(baseId, async () => {
            const activeMatchFields = await Promise.all(
              matchFields.map((field) =>
                this.schemaCache.resolveField(baseId, tableId, field.id, forceRefresh),
              ),
            );
            const translated = await this.translateFields(
              baseId,
              tableId,
              sourceItem.sourceFields,
              "update",
              forceRefresh,
            );
            const formulas = activeMatchFields.map((field) =>
              exactMatchFormula(field.name, translated.fields[field.name]),
            );

            const matches = await this.client.request<AirtableListRecordsResponse>(
              "GET",
              airtablePath(baseId, tableId),
              {
                query: {
                  filterByFormula: andFormula(formulas) ?? "",
                  pageSize: 3,
                },
              },
            );

            if (matches.records.length > 1) {
              return { kind: "multiple" };
            }

            if (matches.records.length === 1) {
              const currentId = matches.records[0].id;
              const updated = await this.client.request<AirtableBatchWriteResponse>(
                "PATCH",
                airtablePath(baseId, tableId),
                {
                  body: {
                    records: [{ id: currentId, fields: translated.fields }],
                  },
                },
              );

              const updatedRecord = updated.records[0];
              if (!updatedRecord) {
                throw new AppError(502, "AIRTABLE_ERROR", "Manual upsert update returned no records");
              }

              return {
                kind: "updated",
                record: updatedRecord,
                recordId: currentId,
                uploads: translated.uploads,
              };
            }

            const created = await this.client.request<AirtableBatchWriteResponse>(
              "POST",
              airtablePath(baseId, tableId),
              {
                body: {
                  records: [{ fields: translated.fields }],
                },
              },
            );

            const createdRecord = created.records[0];
            if (!createdRecord) {
              throw new AppError(502, "AIRTABLE_ERROR", "Manual upsert create returned no records");
            }

            return {
              kind: "created",
              record: createdRecord,
              recordId: createdRecord.id,
              uploads: translated.uploads,
            };
          });

          if (outcome.kind === "multiple") {
            result.failedRecords.push({
              index: sourceItem.index,
              error_code: "UPSERT_MULTIPLE_MATCHES",
              message: "Upsert produced multiple matches",
            });
            completed = true;
            break;
          }

          const normalized = this.normalizeRecord(
            outcome.record,
            tableFields as ResolvedField[],
          );
          result.records.push(normalized);
          result.upsertedCount += 1;
          if (outcome.kind === "updated") {
            result.updatedByUpsertCount += 1;
          } else {
            result.createdByUpsertCount += 1;
          }

          if (outcome.uploads.length > 0) {
            await this.processAttachmentUploads(
              baseId,
              outcome.recordId,
              outcome.uploads,
              result,
              sourceItem.index,
            );
          }
          completed = true;
          break;
        } catch (error) {
          if (this.isQueueOverloadError(error)) {
            throw error;
          }

          lastError = error;
          const isRetryableDrift =
            this.isSchemaDriftWriteError(error) || this.isSchemaDriftSearchError(error);
          if (!isRetryableDrift || attempt >= MAX_SCHEMA_DRIFT_RETRIES - 1) {
            result.failedRecords.push(this.toFailedRecord(error, sourceItem.index, sourceItem.recordId));
            completed = true;
            break;
          }

          await sleep(SCHEMA_DRIFT_RETRY_DELAY_MS);
        }
      }

      if (!completed && lastError) {
        result.failedRecords.push(this.toFailedRecord(lastError, sourceItem.index, sourceItem.recordId));
      }
    }
  }

  private async getRecord(
    baseId: string,
    tableId: string,
    recordId: string,
    returnFieldsInput?: string[],
  ): Promise<NormalizedRecord> {
    if (!isRecordId(recordId)) {
      throw new AppError(404, "RECORD_NOT_FOUND", "Record not found");
    }

    const schema = await this.schemaCache.getBaseSchema(baseId);
    const tableSchema = schema.tableById.get(tableId);

    if (!tableSchema) {
      throw new AppError(404, "TABLE_NOT_FOUND", `Table not found: ${tableId}`);
    }

    let returnFields: ResolvedField[] | undefined;
    if (returnFieldsInput && returnFieldsInput.length > 0) {
      returnFields = [];
      for (const fieldInput of returnFieldsInput) {
        returnFields.push(await this.schemaCache.resolveField(baseId, tableId, fieldInput));
      }
    }

    const query: Record<string, string | string[]> = {};
    if (returnFields && returnFields.length > 0) {
      query["fields[]"] = returnFields.map((field) => field.name);
    }

    const record = await this.client.request<AirtableRecord>(
      "GET",
      airtablePath(baseId, tableId, encodeURIComponent(recordId)),
      { query },
    );

    return this.normalizeRecord(record, tableSchema.fields, returnFields);
  }

  private normalizeRecord(
    record: AirtableRecord,
    allFields: Array<{ id: string; name: string; type: string }>,
    returnFields?: ResolvedField[],
  ): NormalizedRecord {
    const fieldsToEmit = returnFields && returnFields.length > 0 ? returnFields : allFields;

    const normalizedFields: NormalizedField[] = fieldsToEmit.map((field) => {
      const rawValue = record.fields[field.name];
      const value = field.type === "multipleAttachments" ? extractAttachmentOutput(rawValue) : rawValue;

      return {
        field_id: field.id,
        field_name: field.name,
        value: value === undefined ? null : value,
      };
    });

    return {
      record_id: record.id,
      fields: normalizedFields,
    };
  }

  private async translateFields(
    baseId: string,
    tableId: string,
    source: Record<string, unknown>,
    mode: "create" | "update",
    forceRefresh = false,
  ): Promise<TranslateFieldsResult> {
    const fields: Record<string, unknown> = {};
    const uploads: AttachmentUpload[] = [];

    for (const [inputField, inputValue] of Object.entries(source)) {
      const field = await this.schemaCache.resolveField(baseId, tableId, inputField, forceRefresh);

      if (field.type !== "multipleAttachments") {
        fields[field.name] = inputValue;
        continue;
      }

      if (!Array.isArray(inputValue)) {
        throw new AppError(400, "INVALID_BODY", `Attachment field ${field.name} must be an array`);
      }

      const writeItems: Array<{ id?: string; url?: string; filename?: string }> = [];

      for (const item of inputValue) {
        if (!item || typeof item !== "object") {
          throw new AppError(400, "INVALID_BODY", `Invalid attachment item in ${field.name}`);
        }

        const candidate = item as Record<string, unknown>;

        if (typeof candidate.attachment_id === "string") {
          writeItems.push({ id: candidate.attachment_id });
          continue;
        }

        if (typeof candidate.file_url === "string") {
          writeItems.push({
            url: candidate.file_url,
            filename: typeof candidate.filename === "string" ? candidate.filename : undefined,
          });
          continue;
        }

        if (typeof candidate.base64 === "string" && typeof candidate.filename === "string") {
          uploads.push({
            fieldId: field.id,
            base64: candidate.base64,
            filename: candidate.filename,
            contentType:
              typeof candidate.content_type === "string"
                ? candidate.content_type
                : "application/octet-stream",
          });
          continue;
        }

        throw new AppError(400, "INVALID_BODY", `Invalid attachment payload for ${field.name}`);
      }

      if (writeItems.length > 0 || mode === "create") {
        fields[field.name] = writeItems;
      }
    }

    return { fields, uploads };
  }

  private async processAttachmentUploads(
    baseId: string,
    recordId: string,
    uploads: AttachmentUpload[],
    result: OperationResult,
    index?: number,
  ): Promise<void> {
    for (const upload of uploads) {
      try {
        await this.queue.enqueue(baseId, () =>
          this.client.request<unknown>(
            "POST",
            `/v0/${encodeURIComponent(baseId)}/${encodeURIComponent(recordId)}/${encodeURIComponent(upload.fieldId)}/uploadAttachment`,
            {
              body: {
                contentType: upload.contentType,
                filename: upload.filename,
                file: upload.base64,
              },
            },
          ),
        );
      } catch (error) {
        result.failedRecords.push({
          index,
          record_id: recordId,
          error_code: "ATTACHMENT_UPLOAD_FAILED",
          message: error instanceof Error ? error.message : "Attachment upload failed",
        });
      }
    }
  }

  private async findFieldIfExists(
    baseId: string,
    tableId: string,
    fieldInput: string,
  ): Promise<ResolvedField | null> {
    try {
      return await this.schemaCache.resolveField(baseId, tableId, fieldInput);
    } catch (error) {
      if (error instanceof AppError && error.errorCode === "FIELD_NOT_FOUND") {
        return null;
      }

      throw error;
    }
  }

  private async getFieldSchema(
    baseId: string,
    tableId: string,
    fieldId: string,
  ): Promise<AirtableFieldSchema | null> {
    const schema = await this.schemaCache.getBaseSchema(baseId);
    const table = schema.tableById.get(tableId);
    if (!table) {
      return null;
    }

    return table.fields.find((field) => field.id === fieldId) ?? null;
  }

  private async refreshSchemaAfterMutation(baseId: string): Promise<void> {
    await this.schemaCache.getBaseSchema(baseId, true);
  }

  private async isFieldStillPresent(
    baseId: string,
    tableId: string,
    fieldId: string,
  ): Promise<boolean> {
    try {
      await this.schemaCache.resolveField(baseId, tableId, fieldId, true);
      return true;
    } catch (error) {
      if (error instanceof AppError && error.errorCode === "FIELD_NOT_FOUND") {
        return false;
      }

      throw error;
    }
  }

  private normalizeColumn(field: AirtableFieldSchema): NormalizedColumn {
    return {
      field_id: field.id,
      field_name: field.name,
      field_type: field.type,
      description: field.description ?? null,
      options: field.options ?? null,
    };
  }

  private normalizeColumnFromResolved(field: ResolvedField): NormalizedColumn {
    return {
      field_id: field.id,
      field_name: field.name,
      field_type: field.type,
      description: null,
      options: null,
    };
  }

  private toFailedRecord(error: unknown, index?: number, recordId?: string): FailedRecord {
    if (error instanceof AppError) {
      return {
        index,
        record_id: recordId,
        error_code: error.errorCode,
        message: error.message,
      };
    }

    return {
      index,
      record_id: recordId,
      error_code: "AIRTABLE_ERROR",
      message: error instanceof Error ? error.message : "Unexpected error",
    };
  }

  private finalizeResult(result: OperationResult): OperationResult {
    if (result.failedRecords.length > 0 && result.records.length === 0) {
      result.message = "Completed with failures";
    }

    return result;
  }
}
