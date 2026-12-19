import type { z } from "zod";

/** Fetches upstream JSON with a timeout and validates it against `schema`. */
export async function fetchJson<S extends z.ZodType>(
  url: string,
  schema: S,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<z.infer<S>> {
  const { timeoutMs = 8000, ...rest } = init;
  const res = await fetch(url, { ...rest, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) {
    // Error pages (HTML) are noise in logs and in the UI; keep short text/JSON bodies only.
    const text = (await res.text().catch(() => "")).trim();
    const detail = text && !text.startsWith("<") ? `: ${text.slice(0, 160)}` : "";
    throw new Error(`${new URL(url).host} ${res.status}${detail}`);
  }
  return schema.parse(await res.json());
}

const RETRY_MIN_MS = 15_000;
const RETRY_MAX_MS = 10 * 60_000;

/**
 * Caches a loader's outcome so the dashboard costs nothing between upstream refreshes: values live
 * for `ttlMs`, failures are kept for an exponentially growing delay (one log line per attempt) so a
 * down upstream is neither hammered nor logged on every request. Concurrent callers share one
 * in-flight request; `invalidate` forces the next `get` to reload.
 */
export function cached<T>(name: string, ttlMs: number, load: () => Promise<T>) {
  let entry: { until: number; ok: true; data: T } | { until: number; ok: false; error: unknown } | null = null;
  let failures = 0;
  let inflight: Promise<T> | null = null;
  return {
    get(): Promise<T> {
      if (entry && Date.now() < entry.until) return entry.ok ? Promise.resolve(entry.data) : Promise.reject(entry.error);
      inflight ??= load()
        .then(
          (data) => {
            if (failures > 0) console.log(`[${name}] recovered after ${failures} failed attempt(s)`);
            failures = 0;
            entry = { until: Date.now() + ttlMs, ok: true, data };
            return data;
          },
          (error: unknown) => {
            failures++;
            const retryMs = Math.min(RETRY_MIN_MS * 2 ** (failures - 1), RETRY_MAX_MS);
            entry = { until: Date.now() + retryMs, ok: false, error };
            console.error(`[${name}] ${error instanceof Error ? error.message : String(error)} (retry in ${retryMs / 1000}s)`);
            throw error;
          },
        )
        .finally(() => {
          inflight = null;
        });
      return inflight;
    },
    invalidate() {
      entry = null;
    },
  };
}
