import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp, type AppServices } from "../src/app";
import type { AppEnv } from "../src/config/env";
import type { ColumnOperationResult, OperationResult } from "../src/services/airtable-service";
import { MemoryIdempotencyStore } from "../src/services/idempotency-store";

function makeRecordOperationResult(): OperationResult {
  return {
    statusCode: 200,
    message: "OK",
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

function makeColumnCreateResult(): ColumnOperationResult {
  return {
    statusCode: 201,
    message: "Column created",
    column: {
      field_id: "fld123",
      field_name: "Email",
      field_type: "email",
      description: null,
      options: null,
    },
    warnings: [],
    createdCount: 1,
    updatedCount: 0,
    deletedCount: 0,
  };
}

describe("column routes", () => {
  const env: AppEnv = {
    PORT: 3000,
    NODE_ENV: "test",
    AIRTABLE_API_BASE: "https://api.airtable.com",
    AIRTABLE_TOKEN: "pat_test",
    ALLOWED_ORIGINS: ["https://trusted.example.com"],
    LOG_LEVEL: "silent",
    SCHEMA_TTL_MS: 300000,
    BASE_PACE_MS: 0,
    RETRY_MAX_ATTEMPTS: 2,
    RETRY_INITIAL_MS: 1,
    RETRY_MAX_MS: 5,
    REQUEST_TIMEOUT_MS: 1000,
    QUEUE_MAX_SIZE: 10,
    IDEMPOTENCY_TTL_MS: 60000,
    IDEMPOTENCY_WAIT_MS: 50,
  };

  let createColumnCalls = 0;
  let app: ReturnType<typeof createApp>["app"];

  beforeEach(() => {
    createColumnCalls = 0;

    const mockService = {
      search: async () => makeRecordOperationResult(),
      getById: async () => makeRecordOperationResult(),
      create: async () => makeRecordOperationResult(),
      patch: async () => makeRecordOperationResult(),
      remove: async () => makeRecordOperationResult(),
      upsert: async () => makeRecordOperationResult(),
      createColumn: async () => {
        createColumnCalls += 1;
        return makeColumnCreateResult();
      },
      updateColumn: async () => ({
        statusCode: 200,
        message: "Column updated",
        column: {
          field_id: "fld123",
          field_name: "Email 2",
          field_type: "email",
          description: "updated",
          options: null,
        },
        warnings: [],
        createdCount: 0,
        updatedCount: 1,
        deletedCount: 0,
      }),
      deleteColumn: async () => ({
        statusCode: 200,
        message: "Column deleted",
        column: {
          field_id: "fld123",
          field_name: "Email 2",
          field_type: "email",
          description: null,
          options: null,
        },
        warnings: [],
        createdCount: 0,
        updatedCount: 0,
        deletedCount: 1,
      }),
    };

    const mockSchema = {
      listBaseForResponse: async () => ({
        base_id: "app123",
        base_name: "Base",
        tables: [],
      }),
      listTableForResponse: async () => ({
        base_id: "app123",
        base_name: "Base",
        table: { id: "tbl123", name: "Table", fields: [], views: [] },
      }),
    };

    const services: AppServices = {
      airtableService: mockService as any,
      schemaCache: mockSchema as any,
      idempotencyStore: new MemoryIdempotencyStore(60000),
    };

    app = createApp(env, services).app;
  });

  it("replays create column with same idempotency key and body", async () => {
    const payload = {
      name: "Email",
      type: "email",
      if_not_exists: true,
    };

    const first = await request(app)
      .post("/app123/tbl123/columns")
      .set("Origin", "https://trusted.example.com")
      .set("X-Idempotency-Key", "33333333-3333-4333-8333-333333333333")
      .send(payload);

    const second = await request(app)
      .post("/app123/tbl123/columns")
      .set("Origin", "https://trusted.example.com")
      .set("X-Idempotency-Key", "33333333-3333-4333-8333-333333333333")
      .send(payload);

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body).toEqual(first.body);
    expect(createColumnCalls).toBe(1);
    expect(first.body.column.field_id).toBe("fld123");
    expect(first.body.created_count).toBe(1);
  });

  it("maps patch/delete column counters in success response", async () => {
    const patchResponse = await request(app)
      .patch("/app123/tbl123/columns/fld123")
      .set("Origin", "https://trusted.example.com")
      .set("X-Idempotency-Key", "44444444-4444-4444-8444-444444444444")
      .send({ name: "Email 2" });

    const deleteResponse = await request(app)
      .delete("/app123/tbl123/columns/fld123")
      .set("Origin", "https://trusted.example.com")
      .set("X-Idempotency-Key", "55555555-5555-4555-8555-555555555555")
      .send({});

    expect(patchResponse.status).toBe(200);
    expect(patchResponse.body.updated_count).toBe(1);
    expect(patchResponse.body.column.field_name).toBe("Email 2");

    expect(deleteResponse.status).toBe(200);
    expect(deleteResponse.body.deleted_count).toBe(1);
    expect(deleteResponse.body.column.field_id).toBe("fld123");
  });
});

