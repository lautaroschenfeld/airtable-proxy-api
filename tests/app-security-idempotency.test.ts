import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp, type AppServices } from "../src/app";
import type { AppEnv } from "../src/config/env";
import type { OperationResult } from "../src/services/airtable-service";
import { MemoryIdempotencyStore } from "../src/services/idempotency-store";

function makeOperationResult(): OperationResult {
  return {
    statusCode: 201,
    message: "Records created",
    record: null,
    records: [],
    returnedCount: 0,
    createdCount: 1,
    updatedCount: 0,
    deletedCount: 0,
    upsertedCount: 0,
    createdByUpsertCount: 0,
    updatedByUpsertCount: 0,
    failedRecords: [],
    warnings: [],
  };
}

describe("app security and idempotency", () => {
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

  let createCalls = 0;
  let app: ReturnType<typeof createApp>["app"];

  beforeEach(() => {
    createCalls = 0;

    const mockService = {
      search: async () => makeOperationResult(),
      getById: async () => makeOperationResult(),
      create: async () => {
        createCalls += 1;
        return makeOperationResult();
      },
      patch: async () => makeOperationResult(),
      remove: async () => makeOperationResult(),
      upsert: async () => makeOperationResult(),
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

  it("allows /health without origin", async () => {
    const response = await request(app).get("/health");
    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
  });

  it("rejects write request without origin", async () => {
    const response = await request(app).post("/app123/tbl123").send({ records: [{}] });
    expect(response.status).toBe(403);
    expect(response.body.error_code).toBe("FORBIDDEN");
  });

  it("rejects OPTIONS from unknown origin", async () => {
    const response = await request(app)
      .options("/app123/tbl123")
      .set("Origin", "https://evil.example.com");

    expect(response.status).toBe(403);
  });

  it("replays same idempotency key and body", async () => {
    const body = { records: [{ Name: "John" }] };

    const first = await request(app)
      .post("/app123/tbl123")
      .set("Origin", "https://trusted.example.com")
      .set("X-Idempotency-Key", "11111111-1111-4111-8111-111111111111")
      .send(body);

    const second = await request(app)
      .post("/app123/tbl123")
      .set("Origin", "https://trusted.example.com")
      .set("X-Idempotency-Key", "11111111-1111-4111-8111-111111111111")
      .send(body);

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body).toEqual(first.body);
    expect(createCalls).toBe(1);
  });

  it("returns 409 when idempotency key is reused with different body", async () => {
    const first = await request(app)
      .post("/app123/tbl123")
      .set("Origin", "https://trusted.example.com")
      .set("X-Idempotency-Key", "22222222-2222-4222-8222-222222222222")
      .send({ records: [{ Name: "John" }] });

    const second = await request(app)
      .post("/app123/tbl123")
      .set("Origin", "https://trusted.example.com")
      .set("X-Idempotency-Key", "22222222-2222-4222-8222-222222222222")
      .send({ records: [{ Name: "Jane" }] });

    expect(first.status).toBe(201);
    expect(second.status).toBe(409);
    expect(second.body.error_code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(createCalls).toBe(1);
  });
});

