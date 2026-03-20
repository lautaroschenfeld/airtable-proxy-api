import { randomUUID } from "node:crypto";
import request, { type Response } from "supertest";
import { createApp } from "../src/app";
import type { AppEnv } from "../src/config/env";

type FieldSchema = { id: string; name: string; type: string };

type RegistrationFields = {
  primary: FieldSchema;
  email?: FieldSchema;
  phone?: FieldSchema;
};

type Check = {
  name: string;
  ok: boolean;
  detail?: string;
};

const token = process.env.AIRTABLE_TOKEN_TEST;
if (!token) {
  throw new Error("AIRTABLE_TOKEN_TEST is required");
}

const baseId = process.env.AIRTABLE_BASE_ID ?? "app4aqd3Mwz4AcYzN";
const tableId = process.env.AIRTABLE_TABLE_ID ?? "tblIg5IbDYYR0A7Rd";
const allowedOrigin = process.env.ALLOWED_ORIGIN_TEST ?? "https://trusted.example.com";
const deniedOrigin = "https://evil.example.com";
const bulkCreateCount = Number(process.env.FIRE_BULK_CREATE_COUNT ?? 300);
const burstRequests = Number(process.env.FIRE_BURST_REQUESTS ?? 40);
const burstRecordsPerRequest = Number(process.env.FIRE_BURST_RECORDS_PER_REQUEST ?? 3);
const overflowRequests = Number(process.env.FIRE_OVERFLOW_REQUESTS ?? 60);

const commonEnv: Omit<AppEnv, "QUEUE_MAX_SIZE" | "BASE_PACE_MS"> = {
  PORT: 3000,
  NODE_ENV: "test",
  AIRTABLE_API_BASE: "https://api.airtable.com",
  AIRTABLE_TOKEN: token,
  ALLOWED_ORIGINS: [allowedOrigin],
  LOG_LEVEL: "info",
  SCHEMA_TTL_MS: 300000,
  RETRY_MAX_ATTEMPTS: 8,
  RETRY_INITIAL_MS: 500,
  RETRY_MAX_MS: 10000,
  REQUEST_TIMEOUT_MS: 45000,
  IDEMPOTENCY_TTL_MS: 86400000,
  IDEMPOTENCY_WAIT_MS: 10000,
};

const normalApp = createApp({
  ...commonEnv,
  BASE_PACE_MS: 80,
  QUEUE_MAX_SIZE: 4000,
}).app;

const tightQueueApp = createApp({
  ...commonEnv,
  BASE_PACE_MS: 500,
  QUEUE_MAX_SIZE: 10,
}).app;

const checks: Check[] = [];
const findings: string[] = [];
const cleanupIds = new Set<string>();

function addCheck(name: string, ok: boolean, detail?: string): void {
  checks.push({ name, ok, detail });
}

function addFinding(text: string): void {
  findings.push(text);
}

function pickWritableTextField(fields: FieldSchema[]): FieldSchema | undefined {
  const byName = fields.find((f) => /name|nombre/i.test(f.name));
  if (byName) {
    return byName;
  }

  return fields.find((f) =>
    ["singleLineText", "multilineText", "richText", "email", "url", "phoneNumber"].includes(f.type),
  );
}

function pickRegistrationFields(fields: FieldSchema[]): RegistrationFields | undefined {
  const primary = pickWritableTextField(fields);
  if (!primary) {
    return undefined;
  }

  const email =
    fields.find((f) => f.type === "email") ??
    fields.find((f) => /email|correo/i.test(f.name));

  const phone =
    fields.find((f) => f.type === "phoneNumber") ??
    fields.find((f) => /phone|telefono|teléfono|celular/i.test(f.name));

  return { primary, email, phone };
}

function buildRegistrationRecord(
  fieldSet: RegistrationFields,
  value: string,
  sequence: number,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    [fieldSet.primary.id]: value,
  };

  if (fieldSet.email) {
    payload[fieldSet.email.id] = `fire.${sequence}.${Date.now()}@example.test`;
  }

  if (fieldSet.phone) {
    const tail = String(10000000 + (sequence % 89999999));
    payload[fieldSet.phone.id] = `+54911${tail}`;
  }

  return payload;
}

function collectRecordIds(response: Response): string[] {
  const records = response.body?.records;
  if (!Array.isArray(records)) {
    return [];
  }

  return records
    .map((item: unknown) =>
      typeof (item as { record_id?: unknown })?.record_id === "string"
        ? (item as { record_id: string }).record_id
        : null,
    )
    .filter((id: string | null): id is string => Boolean(id));
}

function registerCleanupIds(ids: string[]): void {
  for (const id of ids) {
    cleanupIds.add(id);
  }
}

function describeStatuses(responses: Response[]): string {
  const buckets = new Map<number, number>();
  for (const response of responses) {
    const current = buckets.get(response.status) ?? 0;
    buckets.set(response.status, current + 1);
  }

  return Array.from(buckets.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([status, count]) => `${status}:${count}`)
    .join(",");
}

async function deleteInChunks(ids: string[]): Promise<void> {
  if (ids.length === 0) {
    return;
  }

  for (let i = 0; i < ids.length; i += 200) {
    const chunk = ids.slice(i, i + 200);
    const response = await request(normalApp)
      .delete(`/${baseId}/${tableId}`)
      .set("Origin", allowedOrigin)
      .set("X-Idempotency-Key", randomUUID())
      .send({ record_ids: chunk });

    if (response.status !== 200) {
      addCheck("cleanup chunk", false, `status=${response.status}`);
    }
  }
}

async function main(): Promise<void> {
  const health = await request(normalApp).get("/health");
  addCheck("health", health.status === 200, `status=${health.status}`);

  const schemaResponse = await request(normalApp)
    .get(`/${baseId}/${tableId}/schema`)
    .set("Origin", allowedOrigin);

  if (schemaResponse.status !== 200) {
    throw new Error(`Schema failed: status=${schemaResponse.status}`);
  }

  const fields = (schemaResponse.body?.table?.table?.fields ?? []) as FieldSchema[];
  const registrationFields = pickRegistrationFields(fields);
  if (!registrationFields) {
    throw new Error("No writable text field found");
  }

  addCheck(
    "schema + registration fields",
    true,
    `primary=${registrationFields.primary.name},email=${registrationFields.email?.name ?? "none"},phone=${registrationFields.phone?.name ?? "none"}`,
  );

  const tag = `fire_${Date.now()}_${Math.floor(Math.random() * 1_000_000)}`;

  const originDenied = await request(normalApp)
    .post(`/${baseId}/${tableId}`)
    .set("Origin", deniedOrigin)
    .send({ records: [buildRegistrationRecord(registrationFields, `${tag}_denied`, 1)] });
  addCheck("security origin deny", originDenied.status === 403, `status=${originDenied.status}`);

  const baseline = await request(normalApp)
    .post(`/${baseId}/${tableId}`)
    .set("Origin", allowedOrigin)
    .set("X-Idempotency-Key", randomUUID())
    .send({ records: [buildRegistrationRecord(registrationFields, `${tag}_baseline`, 2)] });

  addCheck(
    "baseline create",
    baseline.status === 201 && baseline.body.created_count === 1 && baseline.body.failed_count === 0,
    `status=${baseline.status},created=${baseline.body.created_count},failed=${baseline.body.failed_count}`,
  );
  registerCleanupIds(collectRecordIds(baseline));

  const duplicateBody = {
    records: [buildRegistrationRecord(registrationFields, `${tag}_dupe_no_idem`, 3)],
  };
  const dupe1 = await request(normalApp)
    .post(`/${baseId}/${tableId}`)
    .set("Origin", allowedOrigin)
    .send(duplicateBody);
  const dupe2 = await request(normalApp)
    .post(`/${baseId}/${tableId}`)
    .set("Origin", allowedOrigin)
    .send(duplicateBody);
  registerCleanupIds(collectRecordIds(dupe1));
  registerCleanupIds(collectRecordIds(dupe2));

  const duplicatedWithoutIdem =
    dupe1.status === 201 &&
    dupe2.status === 201 &&
    (dupe1.body.created_count ?? 0) === 1 &&
    (dupe2.body.created_count ?? 0) === 1;
  addCheck(
    "duplicate submit without idempotency",
    duplicatedWithoutIdem,
    `s1=${dupe1.status},s2=${dupe2.status}`,
  );
  if (duplicatedWithoutIdem) {
    addFinding("Sin X-Idempotency-Key, un doble submit crea duplicados reales (esperable por diseño).");
  }

  const idemKey = randomUUID();
  const idemBody = {
    records: [buildRegistrationRecord(registrationFields, `${tag}_idem_seq`, 4)],
  };
  const idemSeq1 = await request(normalApp)
    .post(`/${baseId}/${tableId}`)
    .set("Origin", allowedOrigin)
    .set("X-Idempotency-Key", idemKey)
    .send(idemBody);
  const idemSeq2 = await request(normalApp)
    .post(`/${baseId}/${tableId}`)
    .set("Origin", allowedOrigin)
    .set("X-Idempotency-Key", idemKey)
    .send(idemBody);
  registerCleanupIds(collectRecordIds(idemSeq1));

  const idemSeqEqual =
    idemSeq1.status === idemSeq2.status &&
    JSON.stringify(idemSeq1.body) === JSON.stringify(idemSeq2.body);
  addCheck("idempotency sequential replay", idemSeqEqual, `s1=${idemSeq1.status},s2=${idemSeq2.status}`);

  const idemConflict = await request(normalApp)
    .post(`/${baseId}/${tableId}`)
    .set("Origin", allowedOrigin)
    .set("X-Idempotency-Key", idemKey)
    .send({ records: [buildRegistrationRecord(registrationFields, `${tag}_idem_conflict`, 5)] });
  addCheck("idempotency conflict", idemConflict.status === 409, `status=${idemConflict.status}`);

  const parallelIdemKey = randomUUID();
  const parallelBody = {
    records: [buildRegistrationRecord(registrationFields, `${tag}_idem_parallel`, 6)],
  };
  const [p1, p2] = await Promise.all([
    request(normalApp)
      .post(`/${baseId}/${tableId}`)
      .set("Origin", allowedOrigin)
      .set("X-Idempotency-Key", parallelIdemKey)
      .send(parallelBody),
    request(normalApp)
      .post(`/${baseId}/${tableId}`)
      .set("Origin", allowedOrigin)
      .set("X-Idempotency-Key", parallelIdemKey)
      .send(parallelBody),
  ]);

  const parallelValid =
    (p1.status === 201 && p2.status === 201 && JSON.stringify(p1.body) === JSON.stringify(p2.body)) ||
    (p1.status === 201 && p2.status === 409) ||
    (p1.status === 409 && p2.status === 201);

  addCheck("idempotency parallel same key", parallelValid, `statuses=${p1.status}/${p2.status}`);
  registerCleanupIds(collectRecordIds(p1));

  const mixedRecords = Array.from({ length: 20 }).map((_, i) => {
    if (i % 2 === 0) {
      return buildRegistrationRecord(registrationFields, `${tag}_mixed_ok_${i}`, 10 + i);
    }

    return { [`non_existing_field_${i}`]: `${tag}_mixed_bad_${i}` };
  });

  const mixed = await request(normalApp)
    .post(`/${baseId}/${tableId}`)
    .set("Origin", allowedOrigin)
    .set("X-Idempotency-Key", randomUUID())
    .send({ records: mixedRecords });

  addCheck(
    "partial success mixed valid/invalid",
    mixed.status === 201 && mixed.body.created_count === 10 && mixed.body.failed_count === 10,
    `status=${mixed.status},created=${mixed.body.created_count},failed=${mixed.body.failed_count}`,
  );
  registerCleanupIds(collectRecordIds(mixed));

  const bulk = await request(normalApp)
    .post(`/${baseId}/${tableId}`)
    .set("Origin", allowedOrigin)
    .set("X-Idempotency-Key", randomUUID())
    .send({
      records: Array.from({ length: bulkCreateCount }).map((_, i) =>
        buildRegistrationRecord(registrationFields, `${tag}_bulk_${i}`, 1000 + i),
      ),
    });

  addCheck(
    `bulk create ${bulkCreateCount} in one request`,
    bulk.status === 201 && bulk.body.created_count === bulkCreateCount && bulk.body.failed_count === 0,
    `status=${bulk.status},created=${bulk.body.created_count},failed=${bulk.body.failed_count}`,
  );
  registerCleanupIds(collectRecordIds(bulk));

  const burstResponses = await Promise.all(
    Array.from({ length: burstRequests }).map((_v, i) =>
      request(normalApp)
        .post(`/${baseId}/${tableId}`)
        .set("Origin", allowedOrigin)
        .set("X-Idempotency-Key", randomUUID())
        .send({
          records: Array.from({ length: burstRecordsPerRequest }).map((_, j) =>
            buildRegistrationRecord(
              registrationFields,
              `${tag}_burst_${i}_${j}`,
              10_000 + i * burstRecordsPerRequest + j,
            ),
          ),
        }),
    ),
  );

  burstResponses.forEach((response) => {
    registerCleanupIds(collectRecordIds(response));
  });

  const burstFailures = burstResponses.filter((response) => response.status !== 201);
  addCheck(
    `concurrent burst ${burstRequests} requests`,
    burstFailures.length === 0,
    `status_buckets=${describeStatuses(burstResponses)}`,
  );

  const overflowResponses = await Promise.all(
    Array.from({ length: overflowRequests }).map((_v, i) =>
      request(tightQueueApp)
        .post(`/${baseId}/${tableId}`)
        .set("Origin", allowedOrigin)
        .set("X-Idempotency-Key", randomUUID())
        .send({
          records: [buildRegistrationRecord(registrationFields, `${tag}_overflow_${i}`, 20_000 + i)],
        }),
    ),
  );

  overflowResponses.forEach((response) => {
    registerCleanupIds(collectRecordIds(response));
  });

  const overflow503Count = overflowResponses.filter((response) => response.status === 503).length;
  const hiddenQueueOverloadInSuccess = overflowResponses.filter((response) => {
    if (response.status !== 201 && response.status !== 200) {
      return false;
    }

    const failed = response.body?.failed_records;
    return (
      Array.isArray(failed) &&
      failed.some((entry: { error_code?: string }) => entry?.error_code === "QUEUE_OVERLOADED")
    );
  }).length;

  addCheck(
    "queue saturation returns explicit 503",
    overflow503Count > 0,
    `status_buckets=${describeStatuses(overflowResponses)},503=${overflow503Count},hidden_in_success=${hiddenQueueOverloadInSuccess}`,
  );

  if (hiddenQueueOverloadInSuccess > 0) {
    addFinding(
      `Con cola saturada, ${hiddenQueueOverloadInSuccess} respuestas devolvieron 201/200 con failed_records=QUEUE_OVERLOADED en vez de 503.`
    );
  }
}

(async () => {
  try {
    await main();
  } finally {
    await deleteInChunks(Array.from(cleanupIds));
  }

  const passed = checks.filter((item) => item.ok).length;
  const failed = checks.length - passed;

  console.log("\n=== FIRE TEST RESULTS ===");
  for (const item of checks) {
    const status = item.ok ? "PASS" : "FAIL";
    const detail = item.detail ? ` (${item.detail})` : "";
    console.log(`[${status}] ${item.name}${detail}`);
  }

  console.log(`\nSummary: ${passed}/${checks.length} passed, ${failed} failed.`);

  if (findings.length > 0) {
    console.log("\nFindings:");
    for (const finding of findings) {
      console.log(`- ${finding}`);
    }
  }

  if (failed > 0) {
    process.exitCode = 1;
  }
})();
