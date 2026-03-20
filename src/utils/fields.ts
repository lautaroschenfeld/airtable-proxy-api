function escapeFieldName(fieldName: string): string {
  return fieldName.replace(/}/g, "\\}");
}

function escapeStringValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function formatAirtableValue(value: unknown): string {
  if (value === null || value === undefined) {
    return "BLANK()";
  }

  if (typeof value === "string") {
    return `"${escapeStringValue(value)}"`;
  }

  if (typeof value === "number") {
    return Number.isFinite(value) ? String(value) : "0";
  }

  if (typeof value === "boolean") {
    return value ? "TRUE()" : "FALSE()";
  }

  if (Array.isArray(value)) {
    return `"${escapeStringValue(JSON.stringify(value))}"`;
  }

  return `"${escapeStringValue(JSON.stringify(value))}"`;
}

export function exactMatchFormula(fieldName: string, value: unknown): string {
  const safeField = escapeFieldName(fieldName);
  if (value === null || value === undefined) {
    return `({${safeField}} = BLANK())`;
  }

  return `({${safeField}} = ${formatAirtableValue(value)})`;
}

export function containsFormula(fieldName: string, searchTerm: string): string {
  const safeField = escapeFieldName(fieldName);
  const safeTerm = escapeStringValue(searchTerm.toLowerCase());
  return `FIND("${safeTerm}", LOWER({${safeField}} & "")) > 0`;
}

export function andFormula(formulas: string[]): string | undefined {
  if (formulas.length === 0) {
    return undefined;
  }

  if (formulas.length === 1) {
    return formulas[0];
  }

  return `AND(${formulas.join(",")})`;
}
