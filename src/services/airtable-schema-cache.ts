import { AppError } from "../utils/errors";
import { isBaseId, isFieldId, isTableId, isViewId, normalizeLookupKey } from "../utils/ids";
import type {
  AirtableBaseListItem,
  AirtableBaseSchemaResponse,
  AirtableFieldSchema,
  AirtableListBasesResponse,
  AirtableTableSchema,
  AirtableViewSchema,
  ResolvedBase,
  ResolvedField,
  ResolvedTable,
  ResolvedView,
} from "../types/airtable";
import { AirtableClient } from "./airtable-client";

interface CachedBaseList {
  bases: AirtableBaseListItem[];
  expiresAt: number;
}

interface TableIndexes {
  byId: Map<string, AirtableFieldSchema>;
  byName: Map<string, AirtableFieldSchema>;
}

interface ViewIndexes {
  byId: Map<string, AirtableViewSchema>;
  byName: Map<string, AirtableViewSchema>;
}

interface CachedBaseSchema {
  base: ResolvedBase;
  tables: AirtableTableSchema[];
  tableById: Map<string, AirtableTableSchema>;
  tableByName: Map<string, AirtableTableSchema>;
  fieldsByTable: Map<string, TableIndexes>;
  viewsByTable: Map<string, ViewIndexes>;
  expiresAt: number;
}

export class AirtableSchemaCache {
  private basesCache: CachedBaseList | null = null;
  private readonly baseSchemas = new Map<string, CachedBaseSchema>();

  constructor(
    private readonly client: AirtableClient,
    private readonly ttlMs: number,
  ) {}

  async resolveBase(baseIdentifier: string, forceRefresh = false): Promise<ResolvedBase> {
    const bases = await this.getBases(forceRefresh);

    const byId = bases.find((base) => base.id === baseIdentifier);
    if (byId) {
      return { id: byId.id, name: byId.name };
    }

    const byName = bases.find(
      (base) => normalizeLookupKey(base.name) === normalizeLookupKey(baseIdentifier),
    );

    if (byName) {
      return { id: byName.id, name: byName.name };
    }

    throw new AppError(404, "BASE_NOT_FOUND", `Base not found: ${baseIdentifier}`);
  }

  async getBaseSchema(
    baseIdentifier: string,
    forceRefresh = false,
  ): Promise<CachedBaseSchema> {
    const resolvedBase = await this.resolveBase(baseIdentifier, forceRefresh);
    const cached = this.baseSchemas.get(resolvedBase.id);

    if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
      return cached;
    }

    const payload = await this.client.request<AirtableBaseSchemaResponse>(
      "GET",
      `/v0/meta/bases/${encodeURIComponent(resolvedBase.id)}/tables`,
    );

    const tableById = new Map<string, AirtableTableSchema>();
    const tableByName = new Map<string, AirtableTableSchema>();
    const fieldsByTable = new Map<string, TableIndexes>();
    const viewsByTable = new Map<string, ViewIndexes>();

    for (const table of payload.tables) {
      tableById.set(table.id, table);
      tableByName.set(normalizeLookupKey(table.name), table);

      const fieldIndexes: TableIndexes = {
        byId: new Map<string, AirtableFieldSchema>(),
        byName: new Map<string, AirtableFieldSchema>(),
      };

      for (const field of table.fields) {
        fieldIndexes.byId.set(field.id, field);
        fieldIndexes.byName.set(normalizeLookupKey(field.name), field);
      }

      const viewIndexes: ViewIndexes = {
        byId: new Map<string, AirtableViewSchema>(),
        byName: new Map<string, AirtableViewSchema>(),
      };

      for (const view of table.views) {
        viewIndexes.byId.set(view.id, view);
        viewIndexes.byName.set(normalizeLookupKey(view.name), view);
      }

      fieldsByTable.set(table.id, fieldIndexes);
      viewsByTable.set(table.id, viewIndexes);
    }

    const schema: CachedBaseSchema = {
      base: resolvedBase,
      tables: payload.tables,
      tableById,
      tableByName,
      fieldsByTable,
      viewsByTable,
      expiresAt: Date.now() + this.ttlMs,
    };

    this.baseSchemas.set(resolvedBase.id, schema);
    return schema;
  }

  async resolveTable(
    baseIdentifier: string,
    tableIdentifier: string,
    forceRefresh = false,
  ): Promise<ResolvedTable> {
    const schema = await this.getBaseSchema(baseIdentifier, forceRefresh);

    let table: AirtableTableSchema | undefined;
    if (isTableId(tableIdentifier)) {
      table = schema.tableById.get(tableIdentifier);
    } else {
      table = schema.tableByName.get(normalizeLookupKey(tableIdentifier));
    }

    if (!table && !forceRefresh) {
      return this.resolveTable(baseIdentifier, tableIdentifier, true);
    }

    if (!table) {
      throw new AppError(404, "TABLE_NOT_FOUND", `Table not found: ${tableIdentifier}`);
    }

    return { id: table.id, name: table.name };
  }

  async resolveField(
    baseIdentifier: string,
    tableIdentifier: string,
    fieldIdentifier: string,
    forceRefresh = false,
  ): Promise<ResolvedField> {
    const schema = await this.getBaseSchema(baseIdentifier, forceRefresh);
    const table = await this.resolveTable(baseIdentifier, tableIdentifier, forceRefresh);

    const indexes = schema.fieldsByTable.get(table.id);
    if (!indexes) {
      throw new AppError(404, "TABLE_NOT_FOUND", `Table not found: ${tableIdentifier}`);
    }

    let field: AirtableFieldSchema | undefined;
    if (isFieldId(fieldIdentifier)) {
      field = indexes.byId.get(fieldIdentifier);
    } else {
      field = indexes.byName.get(normalizeLookupKey(fieldIdentifier));
    }

    if (!field && !forceRefresh) {
      return this.resolveField(baseIdentifier, tableIdentifier, fieldIdentifier, true);
    }

    if (!field) {
      throw new AppError(404, "FIELD_NOT_FOUND", `Field not found: ${fieldIdentifier}`);
    }

    return { id: field.id, name: field.name, type: field.type };
  }

  async resolveView(
    baseIdentifier: string,
    tableIdentifier: string,
    viewIdentifier: string,
    forceRefresh = false,
  ): Promise<ResolvedView> {
    const schema = await this.getBaseSchema(baseIdentifier, forceRefresh);
    const table = await this.resolveTable(baseIdentifier, tableIdentifier, forceRefresh);

    const indexes = schema.viewsByTable.get(table.id);
    if (!indexes) {
      throw new AppError(404, "TABLE_NOT_FOUND", `Table not found: ${tableIdentifier}`);
    }

    let view: AirtableViewSchema | undefined;
    if (isViewId(viewIdentifier)) {
      view = indexes.byId.get(viewIdentifier);
    } else {
      view = indexes.byName.get(normalizeLookupKey(viewIdentifier));
    }

    if (!view && !forceRefresh) {
      return this.resolveView(baseIdentifier, tableIdentifier, viewIdentifier, true);
    }

    if (!view) {
      throw new AppError(404, "VIEW_NOT_FOUND", `View not found: ${viewIdentifier}`);
    }

    return { id: view.id, name: view.name };
  }

  async listBaseForResponse(baseIdentifier: string): Promise<{
    base_id: string;
    base_name: string;
    tables: AirtableTableSchema[];
  }> {
    const schema = await this.getBaseSchema(baseIdentifier);
    return {
      base_id: schema.base.id,
      base_name: schema.base.name,
      tables: schema.tables,
    };
  }

  async listTableForResponse(baseIdentifier: string, tableIdentifier: string): Promise<{
    base_id: string;
    base_name: string;
    table: AirtableTableSchema;
  }> {
    const schema = await this.getBaseSchema(baseIdentifier);
    const table = await this.resolveTable(baseIdentifier, tableIdentifier);
    const completeTable = schema.tableById.get(table.id);

    if (!completeTable) {
      throw new AppError(404, "TABLE_NOT_FOUND", `Table not found: ${tableIdentifier}`);
    }

    return {
      base_id: schema.base.id,
      base_name: schema.base.name,
      table: completeTable,
    };
  }

  private async getBases(forceRefresh = false): Promise<AirtableBaseListItem[]> {
    if (!forceRefresh && this.basesCache && this.basesCache.expiresAt > Date.now()) {
      return this.basesCache.bases;
    }

    let offset: string | undefined;
    const allBases: AirtableBaseListItem[] = [];

    do {
      const payload = await this.client.request<AirtableListBasesResponse>("GET", "/v0/meta/bases", {
        query: offset ? { offset } : undefined,
      });

      allBases.push(...payload.bases);
      offset = payload.offset;
    } while (offset);

    this.basesCache = {
      bases: allBases,
      expiresAt: Date.now() + this.ttlMs,
    };

    return allBases;
  }
}
