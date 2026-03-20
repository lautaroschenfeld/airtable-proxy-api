import { randomUUID } from "node:crypto";
import request from "supertest";
import { createApp } from "../src/app";
import type { AppEnv } from "../src/config/env";

type FieldSchema = { id: string; name: string; type: string };
type ChaosStats = {
  createOk: number;
  patchOk: number;
  upsertOk: number;
  searchOk: number;
  renameOk: number;
  fuzzOk: number;
  overload201: number;
  overload503: number;
  unexpectedStatuses: Array<{ op: string; status: number; body?: unknown }>;
  failedCounts: Array<{ op: string; failedCount: number; sample?: unknown }>;
};

const token = process.env.AIRTABLE_TOKEN_TEST;
if (!token) {
  throw new Error("AIRTABLE_TOKEN_TEST is required");
}

const baseId = process.env.AIRTABLE_BASE_ID ?? "app4aqd3Mwz4AcYzN";
const tableId = process.env.AIRTABLE_TABLE_ID ?? "tblIg5IbDYYR0A7Rd";
const origin = process.env.ALLOWED_ORIGIN_TEST ?? "https://trusted.example.com";

const chaosSeconds = Number(process.env.CHAOS_SECONDS ?? 45);
const chaosFieldBaseName = process.env.CHAOS_FIELD_NAME ?? "chaos_runtime_field";

const env: AppEnv = {
  PORT: 3000,
  NODE_ENV: "test",
  AIRTABLE_API_BASE: "https://api.airtable.com",
  AIRTABLE_TOKEN: token,
  ALLOWED_ORIGINS: [origin],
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

const tightEnv: AppEnv = {
  ...env,
  BASE_PACE_MS: 500,
  QUEUE_MAX_SIZE: 12,
};

const { app } = createApp(env);
const { app: tightApp } = createApp(tightEnv);

const createdIds = new Set<string>();
const stats: ChaosStats = {
  createOk: 0,
  patchOk: 0,
  upsertOk: 0,
  searchOk: 0,
  renameOk: 0,
  fuzzOk: 0,
  overload201: 0,
  overload503: 0,
  unexpectedStatuses: [],
  failedCounts: [],
};

function randomText(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.floor(Math.random() * 1_000_000)}`;
}

function sampleIds(ids: string[], size: number): string[] {
  if (ids.length <= size) {
    return ids;
  }

  const pool = [...ids];
  const out: string[] = [];
  while (out.length < size && pool.length > 0) {
    const index = Math.floor(Math.random() * pool.length);
    const picked = pool.splice(index, 1)[0];
    out.push(picked);
  }
  return out;
}

function pushUnexpected(op: string, status: number, body?: unknown): void {
  stats.unexpectedStatuses.push({ op, status, body });
}

function checkFailedCount(op: string, body: any): void {
  const failedCount = Number(body?.failed_count ?? 0);
  if (failedCount > 0) {
    stats.failedCounts.push({
      op,
      failedCount,
      sample: Array.isArray(body?.failed_records) ? body.failed_records.slice(0, 2) : undefined,
    });
  }
}

async function getTableFields(): Promise<FieldSchema[]> {
  const response = await request(app)
    .get(`/${baseId}/${tableId}/schema`)
    .set("Origin", origin);

  if (response.status !== 200) {
    throw new Error(`Schema failed: ${response.status} ${JSON.stringify(response.body)}`);
  }

  return (response.body?.table?.table?.fields ?? []) as FieldSchema[];
}

async function ensureChaosField(): Promise<FieldSchema> {
  const existing = (await getTableFields()).find((field) =>
    field.name.startsWith(chaosFieldBaseName),
  );

  if (existing) {
    if (existing.name !== chaosFieldBaseName) {
      await request(app)
        .patch(`/${baseId}/${tableId}/columns/${existing.id}`)
        .set("Origin", origin)
        .set("X-Idempotency-Key", randomUUID())
        .send({ name: chaosFieldBaseName });
    }
    return { ...existing, name: chaosFieldBaseName };
  }

  const createResponse = await request(app)
    .post(`/${baseId}/${tableId}/columns`)
    .set("Origin", origin)
    .set("X-Idempotency-Key", randomUUID())
    .send({
      name: chaosFieldBaseName,
      type: "singleLineText",
      description: "Chaos monkey field",
      if_not_exists: true,
    });

  if (createResponse.status !== 200 && createResponse.status !== 201) {
    throw new Error(
      `Unable to create/reuse chaos field: ${createResponse.status} ${JSON.stringify(createResponse.body)}`,
    );
  }

  return {
    id: String(createResponse.body?.column?.field_id),
    name: String(createResponse.body?.column?.field_name),
    type: String(createResponse.body?.column?.field_type),
  };
}

async function createLoop(fieldId: string, stopAt: number): Promise<void> {
  while (Date.now() < stopAt) {
    const response = await request(app)
      .post(`/${baseId}/${tableId}`)
      .set("Origin", origin)
      .set("X-Idempotency-Key", randomUUID())
      .send({
        records: Array.from({ length: 6 }).map((_x, i) => ({
          [fieldId]: randomText(`chaos_create_${i}`),
        })),
      });

    if (response.status !== 201) {
      pushUnexpected("create", response.status, response.body);
      continue;
    }

    stats.createOk += 1;
    checkFailedCount("create", response.body);
    const ids = (response.body?.records ?? [])
      .map((item: any) => item?.record_id)
      .filter((id: unknown): id is string => typeof id === "string");
    for (const id of ids) {
      createdIds.add(id);
    }
  }
}

async function patchLoop(fieldId: string, stopAt: number): Promise<void> {
  while (Date.now() < stopAt) {
    const pool = Array.from(createdIds);
    if (pool.length < 4) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      continue;
    }

    const targets = sampleIds(pool, 6);
    const response = await request(app)
      .patch(`/${baseId}/${tableId}`)
      .set("Origin", origin)
      .set("X-Idempotency-Key", randomUUID())
      .send({
        records: targets.map((recordId, idx) => ({
          record_id: recordId,
          updated_fields: { [fieldId]: randomText(`chaos_patch_${idx}`) },
        })),
      });

    if (response.status !== 200) {
      pushUnexpected("patch", response.status, response.body);
      continue;
    }

    stats.patchOk += 1;
    checkFailedCount("patch", response.body);
  }
}

async function upsertLoop(fieldId: string, stopAt: number): Promise<void> {
  while (Date.now() < stopAt) {
    const response = await request(app)
      .post(`/${baseId}/${tableId}/upsert`)
      .set("Origin", origin)
      .set("X-Idempotency-Key", randomUUID())
      .send({
        match_fields: [fieldId],
        records: [
          { [fieldId]: randomText("chaos_upsert_new_1") },
          { [fieldId]: randomText("chaos_upsert_new_2") },
          { [fieldId]: randomText("chaos_upsert_new") },
        ],
      });

    if (response.status !== 200) {
      pushUnexpected("upsert", response.status, response.body);
      continue;
    }

    stats.upsertOk += 1;
    checkFailedCount("upsert", response.body);
    const ids = (response.body?.records ?? [])
      .map((item: any) => item?.record_id)
      .filter((id: unknown): id is string => typeof id === "string");
    for (const id of ids) {
      createdIds.add(id);
    }
  }
}

async function searchLoop(fieldId: string, stopAt: number): Promise<void> {
  while (Date.now() < stopAt) {
    const response = await request(app)
      .post(`/${baseId}/${tableId}/search`)
      .set("Origin", origin)
      .send({
        field_contains: { [fieldId]: "chaos_" },
        max_results: 25,
      });

    if (response.status !== 200) {
      pushUnexpected("search", response.status, response.body);
      continue;
    }

    stats.searchOk += 1;
  }
}

async function renameColumnLoop(fieldId: string, stopAt: number): Promise<void> {
  let toggle = false;
  while (Date.now() < stopAt) {
    const targetName = toggle ? `${chaosFieldBaseName}_A` : `${chaosFieldBaseName}_B`;
    toggle = !toggle;

    const response = await request(app)
      .patch(`/${baseId}/${tableId}/columns/${fieldId}`)
      .set("Origin", origin)
      .set("X-Idempotency-Key", randomUUID())
      .send({
        name: targetName,
        description: `chaos rename ${Date.now()}`,
      });

    if (response.status !== 200) {
      pushUnexpected("column_rename", response.status, response.body);
    } else {
      stats.renameOk += 1;
    }

    await new Promise((resolve) => setTimeout(resolve, 180));
  }
}

async function fuzzLoop(fieldId: string, stopAt: number): Promise<void> {
  while (Date.now() < stopAt) {
    const cases = [
      request(app)
        .post(`/${baseId}/${tableId}`)
        .set("Origin", origin)
        .send({ records: "bad" }),
      request(app)
        .patch(`/${baseId}/${tableId}`)
        .set("Origin", origin)
        .send({ records: [{ record_id: "rec_bad" }] }),
      request(app)
        .post(`/${baseId}/${tableId}/search`)
        .set("Origin", origin)
        .send({ sort_direction: "SIDEWAYS" }),
      request(app)
        .post(`/${baseId}/${tableId}/upsert`)
        .set("Origin", origin)
        .send({ match_fields: [fieldId], records: [] }),
      request(app)
        .patch(`/${baseId}/${tableId}/columns/${fieldId}`)
        .set("Origin", origin)
        .send({}),
      request(app)
        .delete(`/${baseId}/${tableId}`)
        .set("Origin", origin)
        .send({ record_ids: [] }),
    ];

    const responses = await Promise.all(cases);
    const invalid = responses.filter((resp) => ![400, 404, 409].includes(resp.status));
    if (invalid.length > 0) {
      for (const bad of invalid) {
        pushUnexpected("fuzz", bad.status, bad.body);
      }
    } else {
      stats.fuzzOk += 1;
    }

    await new Promise((resolve) => setTimeout(resolve, 120));
  }
}

async function runOverloadPhase(fieldId: string): Promise<void> {
  const operations = Array.from({ length: 130 }).map((_x, i) =>
    request(tightApp)
      .post(`/${baseId}/${tableId}`)
      .set("Origin", origin)
      .set("X-Idempotency-Key", randomUUID())
      .send({
        records: [{ [fieldId]: randomText(`overload_${i}`) }],
      }),
  );

  const responses = await Promise.allSettled(operations);
  for (const response of responses) {
    if (response.status === "rejected") {
      pushUnexpected("overload_rejected", 0, String(response.reason));
      continue;
    }

    if (response.value.status === 201) {
      stats.overload201 += 1;
      const ids = (response.value.body?.records ?? [])
        .map((item: any) => item?.record_id)
        .filter((id: unknown): id is string => typeof id === "string");
      for (const id of ids) {
        createdIds.add(id);
      }
      continue;
    }

    if (response.value.status === 503) {
      stats.overload503 += 1;
      continue;
    }

    pushUnexpected("overload", response.value.status, response.value.body);
  }
}

async function cleanupRecords(): Promise<void> {
  const ids = Array.from(createdIds);
  for (let i = 0; i < ids.length; i += 180) {
    const chunk = ids.slice(i, i + 180);
    const response = await request(app)
      .delete(`/${baseId}/${tableId}`)
      .set("Origin", origin)
      .set("X-Idempotency-Key", randomUUID())
      .send({ record_ids: chunk });

    if (response.status !== 200) {
      pushUnexpected("cleanup_delete", response.status, response.body);
    }
  }
}

async function restoreFieldName(fieldId: string): Promise<void> {
  const response = await request(app)
    .patch(`/${baseId}/${tableId}/columns/${fieldId}`)
    .set("Origin", origin)
    .set("X-Idempotency-Key", randomUUID())
    .send({ name: chaosFieldBaseName, description: "Chaos monkey field" });

  if (response.status !== 200) {
    pushUnexpected("restore_field_name", response.status, response.body);
  }
}

async function main(): Promise<void> {
  const health = await request(app).get("/health");
  if (health.status !== 200) {
    throw new Error(`health failed: ${health.status}`);
  }

  const field = await ensureChaosField();
  const stopAt = Date.now() + chaosSeconds * 1000;

  await Promise.all([
    createLoop(field.id, stopAt),
    patchLoop(field.id, stopAt),
    upsertLoop(field.id, stopAt),
    searchLoop(field.id, stopAt),
    renameColumnLoop(field.id, stopAt),
    fuzzLoop(field.id, stopAt),
  ]);

  await restoreFieldName(field.id);
  await runOverloadPhase(field.id);
}

(async () => {
  try {
    await main();
  } finally {
    await cleanupRecords();
  }

  const hardFailures = [
    ...stats.unexpectedStatuses.filter((item) => item.status >= 500 && item.status !== 503),
    ...stats.failedCounts.filter((item) => item.failedCount > 0),
  ];

  console.log("=== CHAOS MONKEY SUMMARY ===");
  console.log(`create_ok=${stats.createOk}`);
  console.log(`patch_ok=${stats.patchOk}`);
  console.log(`upsert_ok=${stats.upsertOk}`);
  console.log(`search_ok=${stats.searchOk}`);
  console.log(`rename_ok=${stats.renameOk}`);
  console.log(`fuzz_ok=${stats.fuzzOk}`);
  console.log(`overload_201=${stats.overload201}`);
  console.log(`overload_503=${stats.overload503}`);
  console.log(`unexpected_statuses=${stats.unexpectedStatuses.length}`);
  console.log(`failed_count_entries=${stats.failedCounts.length}`);

  if (stats.unexpectedStatuses.length > 0) {
    console.log(
      "unexpected_sample=",
      JSON.stringify(stats.unexpectedStatuses.slice(0, 8)),
    );
  }

  if (stats.failedCounts.length > 0) {
    console.log("failed_count_sample=", JSON.stringify(stats.failedCounts.slice(0, 8)));
  }

  if (hardFailures.length > 0) {
    process.exitCode = 1;
  }
})();
