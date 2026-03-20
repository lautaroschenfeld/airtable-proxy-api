import { randomUUID } from "node:crypto";
import request from "supertest";
import { createApp } from "../src/app";
import type { AppEnv } from "../src/config/env";

type FieldSchema = { id: string; name: string; type: string };

const token = process.env.AIRTABLE_TOKEN_TEST;
if (!token) {
  throw new Error("AIRTABLE_TOKEN_TEST is required");
}

const baseId = process.env.AIRTABLE_BASE_ID ?? "app4aqd3Mwz4AcYzN";
const tableId = process.env.AIRTABLE_TABLE_ID ?? "tblIg5IbDYYR0A7Rd";
const origin = process.env.ALLOWED_ORIGIN_TEST ?? "https://trusted.example.com";

const env: AppEnv = {
  PORT: 3000,
  NODE_ENV: "test",
  AIRTABLE_API_BASE: "https://api.airtable.com",
  AIRTABLE_TOKEN: token,
  ALLOWED_ORIGINS: [origin],
  LOG_LEVEL: "info",
  SCHEMA_TTL_MS: 300000,
  BASE_PACE_MS: 200,
  RETRY_MAX_ATTEMPTS: 8,
  RETRY_INITIAL_MS: 500,
  RETRY_MAX_MS: 10000,
  REQUEST_TIMEOUT_MS: 45000,
  QUEUE_MAX_SIZE: 4000,
  IDEMPOTENCY_TTL_MS: 86400000,
  IDEMPOTENCY_WAIT_MS: 10000,
};

const { app } = createApp(env);

function pickWritableTextField(fields: FieldSchema[]): FieldSchema | undefined {
  return fields.find((f) =>
    ["singleLineText", "multilineText", "richText", "email", "url", "phoneNumber"].includes(f.type),
  );
}

async function main(): Promise<void> {
  const schemaResp = await request(app)
    .get(`/${baseId}/${tableId}/schema`)
    .set("Origin", origin);

  if (schemaResp.status !== 200) {
    throw new Error(`Schema request failed: ${schemaResp.status} ${JSON.stringify(schemaResp.body)}`);
  }

  const fields = (schemaResp.body?.table?.table?.fields ?? []) as FieldSchema[];
  const field = pickWritableTextField(fields);

  if (!field) {
    throw new Error("No writable text-like field found in table");
  }

  const tag = `bulk1000_${Date.now()}`;
  const payload = {
    records: Array.from({ length: 1000 }).map((_, i) => ({
      [field.name]: `${tag}_${i}`,
    })),
  };

  const started = Date.now();
  const response = await request(app)
    .post(`/${baseId}/${tableId}`)
    .set("Origin", origin)
    .set("X-Idempotency-Key", randomUUID())
    .send(payload);
  const elapsedMs = Date.now() - started;

  const body = response.body ?? {};
  const createdCount = body.created_count ?? 0;
  const failedCount = body.failed_count ?? 0;
  const returned = Array.isArray(body.records) ? body.records.length : 0;

  console.log("--- BULK CREATE 1000 RESULT ---");
  console.log(`status=${response.status}`);
  console.log(`elapsed_ms=${elapsedMs}`);
  console.log(`created_count=${createdCount}`);
  console.log(`failed_count=${failedCount}`);
  console.log(`returned_records=${returned}`);
  console.log(`request_id=${body.request_id ?? "n/a"}`);

  if (failedCount > 0) {
    const sample = Array.isArray(body.failed_records)
      ? body.failed_records.slice(0, 5)
      : [];
    console.log("failed_sample=", JSON.stringify(sample));
  }

  const firstId = body.records?.[0]?.record_id;
  const lastId = body.records?.[body.records.length - 1]?.record_id;
  console.log(`first_record_id=${firstId ?? "n/a"}`);
  console.log(`last_record_id=${lastId ?? "n/a"}`);
}

void main();
