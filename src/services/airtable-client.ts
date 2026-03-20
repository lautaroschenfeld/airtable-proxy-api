import { AppError } from "../utils/errors";
import { sleep } from "../utils/sleep";

interface RequestOptions {
  query?: Record<string, string | number | boolean | Array<string>>;
  body?: unknown;
  timeoutMs?: number;
  onRetry?: () => void;
}

interface AirtableErrorPayload {
  error?:
    | {
        type?: string;
        message?: string;
      }
    | string;
}

function buildUrl(
  apiBase: string,
  path: string,
  query: RequestOptions["query"],
): string {
  const base = apiBase.endsWith("/") ? apiBase.slice(0, -1) : apiBase;
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const url = new URL(`${base}${normalizedPath}`);

  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (Array.isArray(value)) {
        for (const item of value) {
          url.searchParams.append(key, item);
        }
      } else {
        url.searchParams.set(key, String(value));
      }
    }
  }

  return url.toString();
}

function computeBackoff(attempt: number, initialMs: number, maxMs: number): number {
  const exp = Math.min(maxMs, initialMs * 2 ** attempt);
  const jitter = Math.floor(Math.random() * 200);
  return Math.min(maxMs, exp + jitter);
}

export interface AirtableClientConfig {
  apiBase: string;
  token: string;
  maxAttempts: number;
  initialRetryMs: number;
  maxRetryMs: number;
  timeoutMs: number;
}

export class AirtableClient {
  constructor(private readonly config: AirtableClientConfig) {}

  async request<T>(
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    options: RequestOptions = {},
  ): Promise<T> {
    let attempt = 0;

    while (attempt < this.config.maxAttempts) {
      try {
        const url = buildUrl(this.config.apiBase, path, options.query);
        const controller = new AbortController();
        const timeout = setTimeout(
          () => controller.abort(),
          options.timeoutMs ?? this.config.timeoutMs,
        );

        const response = await fetch(url, {
          method,
          headers: {
            Authorization: `Bearer ${this.config.token}`,
            "Content-Type": "application/json",
          },
          body: options.body ? JSON.stringify(options.body) : undefined,
          signal: controller.signal,
        });

        clearTimeout(timeout);

        const responseText = await response.text();
        const json = responseText ? (JSON.parse(responseText) as unknown) : {};

        if (response.ok) {
          return json as T;
        }

        const errorPayload = json as AirtableErrorPayload;
        const errorNode = errorPayload.error;
        const errorType =
          typeof errorNode === "string"
            ? errorNode
            : errorNode?.type ?? "AIRTABLE_ERROR";
        const errorMessage =
          typeof errorNode === "string"
            ? errorNode
            : errorNode?.message ?? `Airtable request failed with ${response.status}`;

        if (response.status === 429) {
          attempt += 1;
          if (attempt >= this.config.maxAttempts) {
            throw new AppError(429, "AIRTABLE_RATE_LIMITED", "Airtable rate limit exceeded");
          }

          options.onRetry?.();
          await sleep(
            computeBackoff(attempt, this.config.initialRetryMs, this.config.maxRetryMs),
          );
          continue;
        }

        if (response.status === 404) {
          throw new AppError(404, errorType, errorMessage);
        }

        if (response.status >= 500) {
          attempt += 1;
          if (attempt >= this.config.maxAttempts) {
            throw new AppError(502, "AIRTABLE_ERROR", errorMessage);
          }

          options.onRetry?.();
          await sleep(
            computeBackoff(attempt, this.config.initialRetryMs, this.config.maxRetryMs),
          );
          continue;
        }

        throw new AppError(response.status, errorType, errorMessage);
      } catch (error) {
        if (error instanceof AppError) {
          throw error;
        }

        attempt += 1;
        if (attempt >= this.config.maxAttempts) {
          throw new AppError(503, "AIRTABLE_ERROR", "Airtable is unavailable");
        }

        options.onRetry?.();
        await sleep(
          computeBackoff(attempt, this.config.initialRetryMs, this.config.maxRetryMs),
        );
      }
    }

    throw new AppError(503, "AIRTABLE_ERROR", "Airtable is unavailable");
  }
}
