import { describe, expect, it, vi } from "vitest";
import { AirtableService } from "../src/services/airtable-service";
import { RateLimitQueueManager } from "../src/services/rate-limit-queue";
import { AppError } from "../src/utils/errors";

describe("AirtableService delete column", () => {
  it("returns COLUMN_DELETE_NOT_SUPPORTED when Airtable rejects DELETE but field still exists", async () => {
    const client = {
      request: vi
        .fn()
        .mockRejectedValueOnce(new AppError(404, "NOT_FOUND", "NOT_FOUND")),
    };

    const schemaCache = {
      resolveBase: vi.fn().mockResolvedValue({ id: "app123", name: "Base" }),
      resolveTable: vi.fn().mockResolvedValue({ id: "tbl123", name: "Table" }),
      resolveField: vi
        .fn()
        .mockResolvedValueOnce({ id: "fld123", name: "Email", type: "email" })
        .mockResolvedValueOnce({ id: "fld123", name: "Email", type: "email" }),
      getBaseSchema: vi.fn().mockResolvedValue({
        tableById: new Map([
          [
            "tbl123",
            {
              id: "tbl123",
              name: "Table",
              fields: [{ id: "fld123", name: "Email", type: "email" }],
              views: [],
            },
          ],
        ]),
      }),
    };

    const service = new AirtableService(
      client as any,
      schemaCache as any,
      new RateLimitQueueManager(0, 100),
    );

    await expect(service.deleteColumn("app123", "tbl123", "fld123")).rejects.toMatchObject({
      statusCode: 501,
      errorCode: "COLUMN_DELETE_NOT_SUPPORTED",
    });
  });
});
