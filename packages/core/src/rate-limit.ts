// ─────────────────────────────────────────────────────────────────────────────
// Rate limiting — fixed-window counters in the atomic store
//
// Each (IP, path, window) gets one counter, incremented atomically, so
// parallel requests can't slip past the limit the way they could with a KV
// read-then-write.
// ─────────────────────────────────────────────────────────────────────────────

import type { RateLimitConfig, AtomicStore } from "./types/index.js";
import { GatelyAuthError } from "./error.js";
import { KV_KEYS } from "./adapters/kv.js";

/** Check rate limit — throws RATE_LIMIT_EXCEEDED (with retryAfter) if over the limit. */
export async function checkRateLimit(
  store: AtomicStore,
  key: string,
  config: RateLimitConfig & { path?: string }
): Promise<{ retryAfter?: number }> {
  if (config.enabled === false) return {};

  const window = getWindowForPath(config);
  const max = getMaxForPath(config);
  const now = Math.floor(Date.now() / 1000);
  const bucket = Math.floor(now / window);

  const { count, expiresAt } = await store.increment(
    KV_KEYS.rateLimit(`${key}:${window}:${bucket}`),
    window
  );
  const retryAfter = Math.max(1, expiresAt - now);

  if (count > max) {
    throw Object.assign(new GatelyAuthError("RATE_LIMIT_EXCEEDED"), { retryAfter });
  }

  return { retryAfter: count >= max ? retryAfter : undefined };
}

function getWindowForPath(config: RateLimitConfig & { path?: string }): number {
  if (config.path && config.customRules?.[config.path]) {
    return config.customRules[config.path]!.window;
  }
  return config.window ?? 10;
}

function getMaxForPath(config: RateLimitConfig & { path?: string }): number {
  if (config.path && config.customRules?.[config.path]) {
    return config.customRules[config.path]!.max;
  }
  return config.max ?? 100;
}

/** Build a rate-limit key from request IP + path */
export function buildRateLimitKey(request: Request, suffix: string): string {
  const ip =
    request.headers.get("CF-Connecting-IP") ??
    request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ??
    "unknown";
  return `${ip}:${suffix}`;
}
