import { z } from "zod";

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  AIRTABLE_API_BASE: z.string().url().default("https://api.airtable.com"),
  AIRTABLE_TOKEN: z.string().min(1, "AIRTABLE_TOKEN is required"),
  ALLOWED_ORIGINS: z.string().optional(),
  CORS_ALLOWED_ORIGINS: z.string().optional(),
  LOG_LEVEL: z.string().default("info"),
  SCHEMA_TTL_MS: z.coerce.number().int().positive().default(300000),
  BASE_PACE_MS: z.coerce.number().int().min(0).default(250),
  RETRY_MAX_ATTEMPTS: z.coerce.number().int().min(1).default(6),
  RETRY_INITIAL_MS: z.coerce.number().int().positive().default(500),
  RETRY_MAX_MS: z.coerce.number().int().positive().default(8000),
  REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),
  QUEUE_MAX_SIZE: z.coerce.number().int().positive().default(2000),
  IDEMPOTENCY_TTL_MS: z.coerce.number().int().positive().default(86_400_000),
  IDEMPOTENCY_WAIT_MS: z.coerce.number().int().positive().default(10_000),
});

export interface AppEnv {
  PORT: number;
  NODE_ENV: "development" | "test" | "production";
  AIRTABLE_API_BASE: string;
  AIRTABLE_TOKEN: string;
  ALLOWED_ORIGINS: string[];
  LOG_LEVEL: string;
  SCHEMA_TTL_MS: number;
  BASE_PACE_MS: number;
  RETRY_MAX_ATTEMPTS: number;
  RETRY_INITIAL_MS: number;
  RETRY_MAX_MS: number;
  REQUEST_TIMEOUT_MS: number;
  QUEUE_MAX_SIZE: number;
  IDEMPOTENCY_TTL_MS: number;
  IDEMPOTENCY_WAIT_MS: number;
}

function parseOrigins(raw?: string): string[] {
  if (!raw) {
    return [];
  }

  return raw
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
}

export function buildEnv(input: NodeJS.ProcessEnv): AppEnv {
  const parsed = envSchema.parse(input);
  const mergedOrigins = parsed.ALLOWED_ORIGINS ?? parsed.CORS_ALLOWED_ORIGINS ?? "";
  const origins = parseOrigins(mergedOrigins);

  if (origins.length === 0) {
    throw new Error(
      "ALLOWED_ORIGINS (or CORS_ALLOWED_ORIGINS) must contain at least one origin",
    );
  }

  return {
    PORT: parsed.PORT,
    NODE_ENV: parsed.NODE_ENV,
    AIRTABLE_API_BASE: parsed.AIRTABLE_API_BASE,
    AIRTABLE_TOKEN: parsed.AIRTABLE_TOKEN,
    ALLOWED_ORIGINS: origins,
    LOG_LEVEL: parsed.LOG_LEVEL,
    SCHEMA_TTL_MS: parsed.SCHEMA_TTL_MS,
    BASE_PACE_MS: parsed.BASE_PACE_MS,
    RETRY_MAX_ATTEMPTS: parsed.RETRY_MAX_ATTEMPTS,
    RETRY_INITIAL_MS: parsed.RETRY_INITIAL_MS,
    RETRY_MAX_MS: parsed.RETRY_MAX_MS,
    REQUEST_TIMEOUT_MS: parsed.REQUEST_TIMEOUT_MS,
    QUEUE_MAX_SIZE: parsed.QUEUE_MAX_SIZE,
    IDEMPOTENCY_TTL_MS: parsed.IDEMPOTENCY_TTL_MS,
    IDEMPOTENCY_WAIT_MS: parsed.IDEMPOTENCY_WAIT_MS,
  };
}

let cachedEnv: AppEnv | undefined;

export function getEnv(): AppEnv {
  if (!cachedEnv) {
    cachedEnv = buildEnv(process.env);
  }

  return cachedEnv;
}

export function resetEnvForTests(): void {
  cachedEnv = undefined;
}
