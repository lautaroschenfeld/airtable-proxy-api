import { randomUUID } from "node:crypto";
import request from "supertest";
import { createApp } from "../src/app";
import type { AppEnv } from "../src/config/env";

type FieldSchema = { id: string; name: string; type: string };
type ApiRecord = { record_id: string; fields: Array<{ field_name: string; value: unknown }> };

type Check = { name: string; ok: boolean; detail?: string };

const token = process.env.AIRTABLE_TOKEN_TEST;
if (!token) {
  throw new Error("AIRTABLE_TOKEN_TEST is required");
}

const baseId = process.env.AIRTABLE_BASE_ID ?? "app4aqd3Mwz4AcYzN";
const tableId = process.env.AIRTABLE_TABLE_ID ?? "tblIg5IbDYYR0A7Rd";
const allowedOrigin = process.env.ALLOWED_ORIGIN_TEST ?? "https://trusted.example.com";

const rounds = Number(process.env.MASS_ROUNDS ?? 2);
const createCount = Number(process.env.MASS_CREATE_COUNT ?? 60);
const upsertExistingCount = Number(process.env.MASS_UPSERT_EXISTING ?? 25);
const upsertNewCount = Number(process.env.MASS_UPSERT_NEW ?? 25);
const concurrentPatchRequests = Number(process.env.MASS_CONCURRENT_PATCH_REQ ?? 20);
const concurrentPatchBatchSize = Number(process.env.MASS_CONCURRENT_PATCH_BATCH ?? 4);

const env: AppEnv = {
  PORT: 3000,
  NODE_ENV: "test",
  AIRTABLE_API_BASE: "https://api.airtable.com",
  AIRTABLE_TOKEN: token,
  ALLOWED_ORIGINS: [allowedOrigin],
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
const checks: Check[] = [];

const cleanupGlobal = new Set<string>();

function addCheck(name: string, ok: boolean, detail?: string): void {
  checks.push({ name, ok, detail });
}

function pickWritableTextField(fields: FieldSchema[]): FieldSchema | undefined {
  return fields.find((f) =>
    ["singleLineText", "multilineText", "richText", "email", "url", "phoneNumber"].includes(f.type),
  );
}

function getFieldValue(record: ApiRecord, fieldName: string): string | undefined {
  const found = record.fields.find((f) => f.field_name === fieldName);
  return typeof found?.value === "string" ? found.value : undefined;
}

async function deleteIds(ids: string[]): Promise<void> {
  if (ids.length === 0) {
    return;
  }

  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += 150) {
    chunks.push(ids.slice(i, i + 150));
  }

  for (const chunk of chunks) {
    const resp = await request(app)
      .delete(`/${baseId}/${tableId}`)
      .set("Origin", allowedOrigin)
      .set("X-Idempotency-Key", randomUUID())
      .send({ record_ids: chunk });

    if (resp.status !== 200) {
      addCheck("cleanup delete chunk", false, `status=${resp.status}`);
    }
  }
}

async function runRound(round: number, field: FieldSchema): Promise<void> {
  const tag = `mx_${Date.now()}_${round}_${Math.floor(Math.random() * 1_000_000)}`;
  const roundCleanup = new Set<string>();

  try {
    const createRecords = Array.from({ length: createCount }).map((_, i) => ({
      [field.name]: `${tag}_create_${i}`,
    }));

    const createResp = await request(app)
      .post(`/${baseId}/${tableId}`)
      .set("Origin", allowedOrigin)
      .set("X-Idempotency-Key", randomUUID())
      .send({ records: createRecords });

    const createOk =
      createResp.status === 201 &&
      createResp.body.failed_count === 0 &&
      (createResp.body.records?.length ?? 0) === createCount;

    addCheck(
      `round ${round}: create ${createCount}`,
      createOk,
      `status=${createResp.status},created=${createResp.body.created_count},failed=${createResp.body.failed_count}`,
    );

    const createdRecords = (createResp.body.records ?? []) as ApiRecord[];
    const createdIds = createdRecords.map((r) => r.record_id);
    createdIds.forEach((id) => {
      roundCleanup.add(id);
      cleanupGlobal.add(id);
    });

    const searchContains = await request(app)
      .post(`/${baseId}/${tableId}/search`)
      .set("Origin", allowedOrigin)
      .send({
        field_contains: { [field.name]: tag },
        max_results: createCount + 50,
      });

    const containsCount = searchContains.body.records?.length ?? 0;
    addCheck(
      `round ${round}: search contains tag`,
      searchContains.status === 200 && containsCount >= createCount,
      `status=${searchContains.status},count=${containsCount}`,
    );

    const patchResp = await request(app)
      .patch(`/${baseId}/${tableId}`)
      .set("Origin", allowedOrigin)
      .set("X-Idempotency-Key", randomUUID())
      .send({
        records: createdIds.map((id, i) => ({
          record_id: id,
          updated_fields: { [field.name]: `${tag}_patch_${i}` },
        })),
      });

    addCheck(
      `round ${round}: patch ${createCount}`,
      patchResp.status === 200 && patchResp.body.failed_count === 0,
      `status=${patchResp.status},updated=${patchResp.body.updated_count},failed=${patchResp.body.failed_count}`,
    );

    const idemBody = {
      records: [{ [field.name]: `${tag}_idem_single` }],
    };
    const idemKey = randomUUID();

    const idemA = await request(app)
      .post(`/${baseId}/${tableId}`)
      .set("Origin", allowedOrigin)
      .set("X-Idempotency-Key", idemKey)
      .send(idemBody);

    const idemB = await request(app)
      .post(`/${baseId}/${tableId}`)
      .set("Origin", allowedOrigin)
      .set("X-Idempotency-Key", idemKey)
      .send(idemBody);

    const idemSame =
      idemA.status === idemB.status && JSON.stringify(idemA.body) === JSON.stringify(idemB.body);

    addCheck(
      `round ${round}: idempotency replay exact`,
      idemSame,
      `a=${idemA.status},b=${idemB.status}`,
    );

    const idemId = idemA.body.records?.[0]?.record_id as string | undefined;
    if (idemId) {
      roundCleanup.add(idemId);
      cleanupGlobal.add(idemId);
    }

    const idemConflict = await request(app)
      .post(`/${baseId}/${tableId}`)
      .set("Origin", allowedOrigin)
      .set("X-Idempotency-Key", idemKey)
      .send({ records: [{ [field.name]: `${tag}_idem_conflict` }] });

    addCheck(
      `round ${round}: idempotency conflict`,
      idemConflict.status === 409,
      `status=${idemConflict.status}`,
    );

    const existingValues: string[] = createdRecords
      .slice(0, upsertExistingCount)
      .map((r) => getFieldValue(r, field.name))
      .filter((v): v is string => Boolean(v));

    const newValues = Array.from({ length: upsertNewCount }).map((_, i) => `${tag}_upsert_new_${i}`);

    const upsertResp = await request(app)
      .post(`/${baseId}/${tableId}/upsert`)
      .set("Origin", allowedOrigin)
      .set("X-Idempotency-Key", randomUUID())
      .send({
        match_fields: [field.name],
        records: [
          ...existingValues.map((v) => ({ [field.name]: v })),
          ...newValues.map((v) => ({ [field.name]: v })),
        ],
      });

    addCheck(
      `round ${round}: upsert mixed existing/new`,
      upsertResp.status === 200 && upsertResp.body.failed_count === 0,
      `status=${upsertResp.status},upserted=${upsertResp.body.upserted_count},failed=${upsertResp.body.failed_count}`,
    );

    const upsertRecords = (upsertResp.body.records ?? []) as ApiRecord[];
    for (const rec of upsertRecords) {
      const value = getFieldValue(rec, field.name);
      if (value && value.startsWith(`${tag}_upsert_new_`)) {
        roundCleanup.add(rec.record_id);
        cleanupGlobal.add(rec.record_id);
      }
    }

    const poolIds = createdIds.slice(0, Math.max(concurrentPatchBatchSize, 30));
    const patchRequests: Array<Promise<request.Response>> = [];

    for (let i = 0; i < concurrentPatchRequests; i += 1) {
      const batch = Array.from({ length: concurrentPatchBatchSize }).map((_, j) => {
        const id = poolIds[(i * concurrentPatchBatchSize + j) % poolIds.length];
        return {
          record_id: id,
          updated_fields: {
            [field.name]: `${tag}_concurrent_${i}_${j}`,
          },
        };
      });

      patchRequests.push(
        request(app)
          .patch(`/${baseId}/${tableId}`)
          .set("Origin", allowedOrigin)
          .set("X-Idempotency-Key", randomUUID())
          .send({ records: batch }),
      );
    }

    const concurrentResults = await Promise.allSettled(patchRequests);
    const failures = concurrentResults.filter(
      (r) => r.status === "rejected" || (r.status === "fulfilled" && r.value.status !== 200),
    );

    addCheck(
      `round ${round}: concurrent patch x${concurrentPatchRequests}`,
      failures.length === 0,
      `failures=${failures.length}`,
    );

    const toDelete = Array.from(roundCleanup);
    const delResp = await request(app)
      .delete(`/${baseId}/${tableId}`)
      .set("Origin", allowedOrigin)
      .set("X-Idempotency-Key", randomUUID())
      .send({ record_ids: toDelete });

    addCheck(
      `round ${round}: delete cleanup set`,
      delResp.status === 200 && delResp.body.failed_count === 0,
      `status=${delResp.status},deleted=${delResp.body.deleted_count},failed=${delResp.body.failed_count}`,
    );

    for (const id of toDelete) {
      cleanupGlobal.delete(id);
    }
  } catch (error) {
    addCheck(
      `round ${round}: unexpected exception`,
      false,
      error instanceof Error ? error.message : String(error),
    );
  }
}

async function main(): Promise<void> {
  const health = await request(app).get("/health");
  addCheck("health", health.status === 200, `status=${health.status}`);

  const schemaResp = await request(app)
    .get(`/${baseId}/${tableId}/schema`)
    .set("Origin", allowedOrigin);

  if (schemaResp.status !== 200) {
    throw new Error(`Schema endpoint failed: status=${schemaResp.status}`);
  }

  const fields = (schemaResp.body.table.table.fields ?? []) as FieldSchema[];
  const writableField = pickWritableTextField(fields);
  if (!writableField) {
    throw new Error("No writable text field found in table schema");
  }

  addCheck("schema + writable field discovery", true, `${writableField.name} (${writableField.type})`);

  for (let i = 1; i <= rounds; i += 1) {
    await runRound(i, writableField);
  }
}

(async () => {
  try {
    await main();
  } finally {
    await deleteIds(Array.from(cleanupGlobal));
  }

  const passed = checks.filter((c) => c.ok).length;
  const failed = checks.length - passed;

  for (const c of checks) {
    const mark = c.ok ? "PASS" : "FAIL";
    const detail = c.detail ? ` (${c.detail})` : "";
    console.log(`[${mark}] ${c.name}${detail}`);
  }

  console.log(`\nMass summary: ${passed}/${checks.length} passed, ${failed} failed.`);

  if (failed > 0) {
    process.exitCode = 1;
  }
})();
