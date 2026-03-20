import { randomUUID } from "node:crypto";
import request from "supertest";
import { createApp } from "../src/app";
import type { AppEnv } from "../src/config/env";

type FieldSchema = { id: string; name: string; type: string };

const env: AppEnv = {
  PORT: 3000,
  NODE_ENV: "test",
  AIRTABLE_API_BASE: "https://api.airtable.com",
  AIRTABLE_TOKEN: process.env.AIRTABLE_TOKEN_TEST!,
  ALLOWED_ORIGINS: ["https://trusted.example.com"],
  LOG_LEVEL: "info",
  SCHEMA_TTL_MS: 300000,
  BASE_PACE_MS: 80,
  RETRY_MAX_ATTEMPTS: 8,
  RETRY_INITIAL_MS: 500,
  RETRY_MAX_MS: 10000,
  REQUEST_TIMEOUT_MS: 45000,
  QUEUE_MAX_SIZE: 4000,
  IDEMPOTENCY_TTL_MS: 86400000,
  IDEMPOTENCY_WAIT_MS: 10000,
};

const { app } = createApp(env);
const baseId = "app4aqd3Mwz4AcYzN";
const tableId = "tblIg5IbDYYR0A7Rd";
const origin = "https://trusted.example.com";

function pick(fields: FieldSchema[]) {
  const primary = fields.find((f) => /name|nombre/i.test(f.name))!;
  const email = fields.find((f) => f.type === "email") ?? fields.find((f) => /email|correo/i.test(f.name));
  const phone = fields.find((f) => f.type === "phoneNumber") ?? fields.find((f) => /phone|telefono|teléfono|celular/i.test(f.name));
  return { primary, email, phone };
}

function rec(primary: string, emailName?: string, phoneName?: string, i?: number) {
  const r: Record<string, unknown> = { Name2: primary };
  if (emailName) r[emailName] = `f.${Date.now()}.${i}@example.test`;
  if (phoneName) r[phoneName] = `+54911${String(10000000 + (i ?? 0))}`;
  return r;
}

async function main() {
  const schema = await request(app).get(`/${baseId}/${tableId}/schema`).set("Origin", origin);
  const fields = schema.body?.table?.table?.fields as FieldSchema[];
  const f = pick(fields);

  const tag = `bulk_dbg_${Date.now()}`;
  const records = Array.from({ length: 200 }).map((_, i) => {
    const payload: Record<string, unknown> = {
      [f.primary.name]: `${tag}_${i}`,
    };
    if (f.email) payload[f.email.name] = `f.${Date.now()}.${i}@example.test`;
    if (f.phone) payload[f.phone.name] = `+54911${String(10000000 + i)}`;
    return payload;
  });

  const response = await request(app)
    .post(`/${baseId}/${tableId}`)
    .set("Origin", origin)
    .set("X-Idempotency-Key", randomUUID())
    .send({ records });

  console.log("status", response.status);
  console.log("created", response.body.created_count, "failed", response.body.failed_count);
  console.log("sample_failed", JSON.stringify((response.body.failed_records ?? []).slice(0, 10)));

  const ids = (response.body.records ?? []).map((r: any) => r.record_id);
  if (ids.length) {
    await request(app)
      .delete(`/${baseId}/${tableId}`)
      .set("Origin", origin)
      .set("X-Idempotency-Key", randomUUID())
      .send({ record_ids: ids });
  }
}

void main();
