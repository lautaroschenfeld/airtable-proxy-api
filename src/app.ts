import express from "express";
import { getEnv, type AppEnv } from "./config/env";
import { createLogger } from "./utils/logger";
import { requestIdMiddleware } from "./middleware/request-id";
import { createRequestLogger } from "./middleware/request-logger";
import { createCorsMiddleware } from "./middleware/cors";
import { createTrustedOriginGuard } from "./middleware/trusted-origin";
import { createErrorHandler, notFoundHandler } from "./middleware/error-handler";
import { createHealthRouter } from "./routes/health";
import { createSchemaRouter } from "./routes/schema";
import { createRecordsRouter } from "./routes/records";
import { AirtableClient } from "./services/airtable-client";
import { AirtableSchemaCache } from "./services/airtable-schema-cache";
import { RateLimitQueueManager } from "./services/rate-limit-queue";
import { AirtableService } from "./services/airtable-service";
import { MemoryIdempotencyStore } from "./services/idempotency-store";

export interface AppServices {
  airtableService: AirtableService;
  schemaCache: AirtableSchemaCache;
  idempotencyStore: MemoryIdempotencyStore;
}

export function createDefaultServices(env: AppEnv): AppServices {
  const client = new AirtableClient({
    apiBase: env.AIRTABLE_API_BASE,
    token: env.AIRTABLE_TOKEN,
    maxAttempts: env.RETRY_MAX_ATTEMPTS,
    initialRetryMs: env.RETRY_INITIAL_MS,
    maxRetryMs: env.RETRY_MAX_MS,
    timeoutMs: env.REQUEST_TIMEOUT_MS,
  });

  const schemaCache = new AirtableSchemaCache(client, env.SCHEMA_TTL_MS);
  const queue = new RateLimitQueueManager(env.BASE_PACE_MS, env.QUEUE_MAX_SIZE);
  const airtableService = new AirtableService(client, schemaCache, queue);
  const idempotencyStore = new MemoryIdempotencyStore(env.IDEMPOTENCY_TTL_MS);

  return {
    airtableService,
    schemaCache,
    idempotencyStore,
  };
}

export function createApp(envInput?: AppEnv, servicesInput?: AppServices) {
  const env = envInput ?? getEnv();
  const logger = createLogger(env.LOG_LEVEL);
  const services = servicesInput ?? createDefaultServices(env);

  const app = express();

  app.disable("x-powered-by");
  app.use(express.json({ limit: "10mb" }));
  app.use(requestIdMiddleware);
  app.use(createRequestLogger(logger));

  app.use(createHealthRouter());

  app.use(createCorsMiddleware(env.ALLOWED_ORIGINS));
  app.use(createTrustedOriginGuard(env.ALLOWED_ORIGINS));

  app.use(createSchemaRouter(services.schemaCache));
  app.use(
    createRecordsRouter(
      services.airtableService,
      services.idempotencyStore,
      env.IDEMPOTENCY_WAIT_MS,
    ),
  );

  app.use(notFoundHandler);
  app.use(createErrorHandler(logger));

  return {
    app,
    services,
  };
}
