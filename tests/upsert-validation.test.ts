import { describe, expect, it } from "vitest";
import { AirtableService } from "../src/services/airtable-service";
import { RateLimitQueueManager } from "../src/services/rate-limit-queue";
import { AppError } from "../src/utils/errors";

describe("AirtableService upsert validation", () => {
  it("rejects invalid match field types", async () => {
    const client = {
      request: async () => ({}),
    };

    const schemaCache = {
      resolveBase: async () => ({ id: "app123", name: "Base" }),
      resolveTable: async () => ({ id: "tbl123", name: "Table" }),
      getBaseSchema: async () => ({
        tableById: new Map([
          [
            "tbl123",
            {
              id: "tbl123",
              name: "Table",
              fields: [{ id: "fld1", name: "Attachments", type: "multipleAttachments" }],
              views: [],
            },
          ],
        ]),
      }),
      resolveField: async () => ({
        id: "fld1",
        name: "Attachments",
        type: "multipleAttachments",
      }),
    };

    const service = new AirtableService(
      client as any,
      schemaCache as any,
      new RateLimitQueueManager(0, 10),
    );

    let thrown: unknown;
    try {
      await service.upsert("app123", "tbl123", {
        match_fields: ["Attachments"],
        records: [{ Attachments: [] }],
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(AppError);
    const appError = thrown as AppError;
    expect(appError.statusCode).toBe(400);
    expect(appError.errorCode).toBe("UPSERT_INVALID_MATCH_FIELD_TYPE");
  });
});
