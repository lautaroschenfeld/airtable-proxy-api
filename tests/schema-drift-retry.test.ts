import { describe, expect, it, vi } from "vitest";
import { AirtableService } from "../src/services/airtable-service";
import { RateLimitQueueManager } from "../src/services/rate-limit-queue";
import { AppError } from "../src/utils/errors";

describe("AirtableService schema drift retry", () => {
  it("retries create chunk after UNKNOWN_FIELD_NAME using refreshed field ids", async () => {
    let schemaRefreshed = false;

    const requestMock = vi
      .fn()
      .mockRejectedValueOnce(
        new AppError(422, "UNKNOWN_FIELD_NAME", 'Unknown field name: "Email OLD"'),
      )
      .mockResolvedValueOnce({
        records: [
          {
            id: "rec123",
            fields: {
              "Name NEW": "John",
              "Email NEW": "john@example.com",
            },
          },
        ],
      });

    const client = {
      request: requestMock,
    };

    const schemaCache = {
      resolveBase: vi.fn().mockResolvedValue({ id: "app123", name: "Base" }),
      resolveTable: vi.fn().mockResolvedValue({ id: "tbl123", name: "Table" }),
      getBaseSchema: vi.fn().mockImplementation(
        async (_baseId: string, forceRefresh = false) => {
          if (forceRefresh) {
            schemaRefreshed = true;
          }

          return {
            tableById: new Map([
              [
                "tbl123",
                {
                  id: "tbl123",
                  name: "Table",
                  fields: [
                    { id: "fldName", name: "Name NEW", type: "singleLineText" },
                    { id: "fldEmail", name: "Email NEW", type: "email" },
                  ],
                  views: [],
                },
              ],
            ]),
          };
        },
      ),
      resolveField: vi.fn().mockImplementation(
        async (
          _baseId: string,
          _tableId: string,
          fieldIdentifier: string,
          forceRefresh = false,
        ) => {
          const useRefreshed = forceRefresh || schemaRefreshed;

          if (fieldIdentifier === "fldName") {
            return {
              id: "fldName",
              name: useRefreshed ? "Name NEW" : "Name OLD",
              type: "singleLineText",
            };
          }

          if (fieldIdentifier === "fldEmail") {
            return {
              id: "fldEmail",
              name: useRefreshed ? "Email NEW" : "Email OLD",
              type: "email",
            };
          }

          throw new AppError(404, "FIELD_NOT_FOUND", `Field not found: ${fieldIdentifier}`);
        },
      ),
    };

    const service = new AirtableService(
      client as any,
      schemaCache as any,
      new RateLimitQueueManager(0, 100),
    );

    const result = await service.create("app123", "tbl123", {
      records: [
        {
          fldName: "John",
          fldEmail: "john@example.com",
        },
      ],
    });

    expect(result.createdCount).toBe(1);
    expect(result.failedRecords.length).toBe(0);
    expect(requestMock).toHaveBeenCalledTimes(2);

    const secondCallBody = requestMock.mock.calls[1]?.[2]?.body as {
      records: Array<{ fields: Record<string, unknown> }>;
    };

    expect(secondCallBody.records[0].fields).toEqual({
      "Name NEW": "John",
      "Email NEW": "john@example.com",
    });
  });
});
