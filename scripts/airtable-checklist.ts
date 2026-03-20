import request from "supertest";
import { createApp } from "../src/app";
import type { AppEnv } from "../src/config/env";

type CheckResult = { name: string; ok: boolean; detail?: string };

const token = process.env.AIRTABLE_TOKEN_TEST;
if (!token) {
  throw new Error("AIRTABLE_TOKEN_TEST is required");
}

const baseId = "app4aqd3Mwz4AcYzN";
const tableId = "tblIg5IbDYYR0A7Rd";
const viewId = "viwAzpubmDa2fINyn";
const allowedOrigin = "https://trusted.example.com";
const deniedOrigin = "https://evil.example.com";

const env: AppEnv = {
  PORT: 3000,
  NODE_ENV: "test",
  AIRTABLE_API_BASE: "https://api.airtable.com",
  AIRTABLE_TOKEN: token,
  ALLOWED_ORIGINS: [allowedOrigin],
  LOG_LEVEL: "info",
  SCHEMA_TTL_MS: 300000,
  BASE_PACE_MS: 250,
  RETRY_MAX_ATTEMPTS: 6,
  RETRY_INITIAL_MS: 500,
  RETRY_MAX_MS: 8000,
  REQUEST_TIMEOUT_MS: 30000,
  QUEUE_MAX_SIZE: 2000,
  IDEMPOTENCY_TTL_MS: 86_400_000,
  IDEMPOTENCY_WAIT_MS: 10_000,
};

const { app } = createApp(env);

const results: CheckResult[] = [];
const createdForCleanup = new Set<string>();

function add(name: string, ok: boolean, detail?: string): void {
  results.push({ name, ok, detail });
}

function randomText(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.floor(Math.random() * 1_000_000)}`;
}

async function main(): Promise<void> {
  const health = await request(app).get("/health");
  add("health 200", health.status === 200, `status=${health.status}`);

  const noOrigin = await request(app).get(`/${baseId}/schema`);
  add("protected route without Origin => 403", noOrigin.status === 403, `status=${noOrigin.status}`);

  const badOrigin = await request(app)
    .get(`/${baseId}/schema`)
    .set("Origin", deniedOrigin);
  add("unknown Origin => 403", badOrigin.status === 403, `status=${badOrigin.status}`);

  const badReferer = await request(app)
    .get(`/${baseId}/schema`)
    .set("Origin", allowedOrigin)
    .set("Referer", "https://evil.example.com/page");
  add("mismatched Referer => 403", badReferer.status === 403, `status=${badReferer.status}`);

  const preflight = await request(app)
    .options(`/${baseId}/${tableId}`)
    .set("Origin", deniedOrigin);
  add("OPTIONS unknown Origin => 403", preflight.status === 403, `status=${preflight.status}`);

  const baseSchema = await request(app)
    .get(`/${baseId}/schema`)
    .set("Origin", allowedOrigin);
  add("base schema 200", baseSchema.status === 200, `status=${baseSchema.status}`);

  const tableSchemaResp = await request(app)
    .get(`/${baseId}/${tableId}/schema`)
    .set("Origin", allowedOrigin);
  add("table schema 200", tableSchemaResp.status === 200, `status=${tableSchemaResp.status}`);

  if (tableSchemaResp.status !== 200) {
    throw new Error(`Table schema failed: ${tableSchemaResp.status}`);
  }

  const tableSchema = tableSchemaResp.body.table.table as {
    fields: Array<{ id: string; name: string; type: string }>;
    views: Array<{ id: string; name: string }>;
  };

  const allFields = tableSchema.fields;
  const writableTextField = allFields.find((f) =>
    ["singleLineText", "multilineText", "richText", "email", "url", "phoneNumber"].includes(
      f.type,
    ),
  );
  if (!writableTextField) {
    throw new Error("No writable text-like field found for mutation checks");
  }

  const optionalSecondField = allFields.find((f) => f.id !== writableTextField.id);

  const searchNoFilter = await request(app)
    .post(`/${baseId}/${tableId}/search`)
    .set("Origin", allowedOrigin)
    .send({ max_results: 5 });
  add("search basic 200", searchNoFilter.status === 200, `status=${searchNoFilter.status}`);

  const firstRecord = searchNoFilter.body.records?.[0] as
    | { record_id: string; fields: Array<{ field_name: string; value: unknown }> }
    | undefined;

  if (firstRecord) {
    const usableField = firstRecord.fields.find(
      (f) => typeof f.value === "string" && String(f.value).trim().length > 1,
    );

    if (usableField) {
      const exact = await request(app)
        .post(`/${baseId}/${tableId}/search`)
        .set("Origin", allowedOrigin)
        .send({
          field_filters: {
            [usableField.field_name]: usableField.value,
          },
          max_results: 5,
        });
      add("search field_filters", exact.status === 200, `status=${exact.status}`);

      const containsTerm = String(usableField.value).slice(0, 2).toLowerCase();
      const contains = await request(app)
        .post(`/${baseId}/${tableId}/search`)
        .set("Origin", allowedOrigin)
        .send({
          field_contains: {
            [usableField.field_name]: containsTerm,
          },
          max_results: 5,
        });
      add("search field_contains", contains.status === 200, `status=${contains.status}`);
    }

    const byRecordId = await request(app)
      .post(`/${baseId}/${tableId}/search`)
      .set("Origin", allowedOrigin)
      .send({
        record_id: firstRecord.record_id,
        field_filters: {
          [writableTextField.name]: "THIS_MUST_BE_IGNORED",
        },
      });

    const recordIdOk =
      byRecordId.status === 200 && byRecordId.body.record?.record_id === firstRecord.record_id;
    add("search record_id ignores filters", recordIdOk, `status=${byRecordId.status}`);

    const max3 = await request(app)
      .post(`/${baseId}/${tableId}/search`)
      .set("Origin", allowedOrigin)
      .send({ max_results: 3 });
    const max3Ok = max3.status === 200 && (max3.body.records?.length ?? 0) <= 3;
    add("search max_results", max3Ok, `status=${max3.status},count=${max3.body.records?.length ?? 0}`);

    if (optionalSecondField) {
      const retFields = await request(app)
        .post(`/${baseId}/${tableId}/search`)
        .set("Origin", allowedOrigin)
        .send({
          max_results: 1,
          return_fields: [writableTextField.id, optionalSecondField.name],
        });
      const fieldsCount = retFields.body.records?.[0]?.fields?.length ?? -1;
      add(
        "search return_fields",
        retFields.status === 200 && fieldsCount === 2,
        `status=${retFields.status},fields=${fieldsCount}`,
      );
    }

    const sortResp = await request(app)
      .post(`/${baseId}/${tableId}/search`)
      .set("Origin", allowedOrigin)
      .send({
        max_results: 5,
        sort_by: writableTextField.name,
        sort_direction: "asc",
      });
    add("search sort_by + sort_direction", sortResp.status === 200, `status=${sortResp.status}`);

    const viewResp = await request(app)
      .post(`/${baseId}/${tableId}/search`)
      .set("Origin", allowedOrigin)
      .send({ max_results: 5, view: viewId });
    add("search view", viewResp.status === 200, `status=${viewResp.status}`);
  } else {
    add("search dataset available", false, "No records available to validate all search variants");
  }

  const createPayload = {
    records: Array.from({ length: 12 }).map((_v, i) => ({
      [writableTextField.name]: randomText(`codex_create_${i}`),
    })),
  };

  const createResp = await request(app)
    .post(`/${baseId}/${tableId}`)
    .set("Origin", allowedOrigin)
    .set("X-Idempotency-Key", "f0f2d4ee-2e0d-4f0c-8f1e-a740a9d10701")
    .send(createPayload);

  add("create >10 chunked", createResp.status === 201, `status=${createResp.status}`);

  const createdIds: string[] = (createResp.body.records ?? []).map((r: any) => r.record_id);
  createdIds.forEach((id) => createdForCleanup.add(id));

  const patchResp = await request(app)
    .patch(`/${baseId}/${tableId}`)
    .set("Origin", allowedOrigin)
    .set("X-Idempotency-Key", "a95bdbec-ef0f-4f8b-8c4d-ef0f420e5223")
    .send({
      records: createdIds.map((id, i) => ({
        record_id: id,
        updated_fields: {
          [writableTextField.name]: randomText(`codex_patch_${i}`),
        },
      })),
    });
  add("patch multiple", patchResp.status === 200, `status=${patchResp.status}`);

  const upsertMatchValue = randomText("codex_upsert_match");
  const upsertCreate = await request(app)
    .post(`/${baseId}/${tableId}/upsert`)
    .set("Origin", allowedOrigin)
    .set("X-Idempotency-Key", "276368cc-2d2f-4c80-9d12-4f8479666b43")
    .send({
      match_fields: [writableTextField.name],
      records: [{ [writableTextField.name]: upsertMatchValue }],
    });
  add("upsert create when not exists", upsertCreate.status === 200, `status=${upsertCreate.status}`);

  const upsertCreatedIds: string[] = (upsertCreate.body.records ?? []).map((r: any) => r.record_id);
  upsertCreatedIds.forEach((id) => createdForCleanup.add(id));

  const upsertUpdate = await request(app)
    .post(`/${baseId}/${tableId}/upsert`)
    .set("Origin", allowedOrigin)
    .set("X-Idempotency-Key", "e96fd9a8-ae91-4130-8cc1-f807f08d6c65")
    .send({
      match_fields: [writableTextField.name],
      records: [{ [writableTextField.name]: upsertMatchValue }],
    });
  add("upsert update when exists", upsertUpdate.status === 200, `status=${upsertUpdate.status}`);

  const missingMatchFields = await request(app)
    .post(`/${baseId}/${tableId}/upsert`)
    .set("Origin", allowedOrigin)
    .send({ records: [{ [writableTextField.name]: randomText("missing_match") }] });
  add("upsert missing match_fields => error", missingMatchFields.status === 400, `status=${missingMatchFields.status}`);

  const invalidMatchTypeField = allFields.find((f) =>
    ["multipleAttachments", "multipleRecordLinks", "multipleSelects", "lookup", "rollup", "formula"].includes(
      f.type,
    ),
  );
  if (invalidMatchTypeField) {
    const invalidMatchType = await request(app)
      .post(`/${baseId}/${tableId}/upsert`)
      .set("Origin", allowedOrigin)
      .send({
        match_fields: [invalidMatchTypeField.name],
        records: [{ [invalidMatchTypeField.name]: "x" }],
      });
    add(
      "upsert invalid match field type",
      invalidMatchType.status === 400,
      `status=${invalidMatchType.status}`,
    );
  } else {
    add("upsert invalid match field type", true, "Skipped: no invalid-type field found in schema");
  }

  const idemBody = {
    records: [{ [writableTextField.name]: randomText("codex_idem") }],
  };
  const idemKey = "0cefc595-30c6-4e75-b4aa-f7dbd0f8b124";

  const idem1 = await request(app)
    .post(`/${baseId}/${tableId}`)
    .set("Origin", allowedOrigin)
    .set("X-Idempotency-Key", idemKey)
    .send(idemBody);

  const idem2 = await request(app)
    .post(`/${baseId}/${tableId}`)
    .set("Origin", allowedOrigin)
    .set("X-Idempotency-Key", idemKey)
    .send(idemBody);

  const idemSameOk = idem1.status === idem2.status && JSON.stringify(idem1.body) === JSON.stringify(idem2.body);
  add("idempotency replay same key+body", idemSameOk, `s1=${idem1.status},s2=${idem2.status}`);

  const idemIds: string[] = (idem1.body.records ?? []).map((r: any) => r.record_id);
  idemIds.forEach((id) => createdForCleanup.add(id));

  const idemConflict = await request(app)
    .post(`/${baseId}/${tableId}`)
    .set("Origin", allowedOrigin)
    .set("X-Idempotency-Key", idemKey)
    .send({ records: [{ [writableTextField.name]: randomText("codex_idem_other") }] });
  add(
    "idempotency conflict same key+different body",
    idemConflict.status === 409,
    `status=${idemConflict.status}`,
  );

  if (createdIds.length > 0) {
    const deleteResp = await request(app)
      .delete(`/${baseId}/${tableId}`)
      .set("Origin", allowedOrigin)
      .set("X-Idempotency-Key", "5f593803-5eab-4ed8-8dcf-8f8be5d7f307")
      .send({ record_ids: createdIds });
    add("delete multiple", deleteResp.status === 200, `status=${deleteResp.status}`);
    createdIds.forEach((id) => createdForCleanup.delete(id));
  }
}

async function cleanup(): Promise<void> {
  const ids = Array.from(createdForCleanup);
  if (ids.length === 0) {
    return;
  }

  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += 10) {
    chunks.push(ids.slice(i, i + 10));
  }

  for (const chunk of chunks) {
    await request(app)
      .delete(`/${baseId}/${tableId}`)
      .set("Origin", allowedOrigin)
      .set("X-Idempotency-Key", `cleanup-${Date.now()}-${Math.random()}`)
      .send({ record_ids: chunk });
  }
}

(async () => {
  try {
    await main();
  } finally {
    await cleanup();
  }

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;

  for (const result of results) {
    const mark = result.ok ? "PASS" : "FAIL";
    const detail = result.detail ? ` (${result.detail})` : "";
    console.log(`[${mark}] ${result.name}${detail}`);
  }

  console.log(`\nSummary: ${passed}/${results.length} passed, ${failed} failed.`);

  if (failed > 0) {
    process.exitCode = 1;
  }
})();

