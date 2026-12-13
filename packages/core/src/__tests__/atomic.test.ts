// ─────────────────────────────────────────────────────────────────────────────
// Atomic store + concurrency tests — run inside workerd with real D1, KV and
// Durable Object bindings (see vitest.config.ts).
//
// Each security check is hit with many parallel requests: one-time tokens
// must be redeemed at most once, and attempt/rate limits must hold exactly.
// ─────────────────────────────────────────────────────────────────────────────

import { env } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import type { AtomicStore, GatelyAuthOptions } from "../types/index.js";
import {
  createD1Adapter,
  createKVStore,
  createD1AtomicStore,
  createInMemoryAtomicStore,
  resolveAtomicStore,
  purgeExpiredD1Atomic,
} from "../adapters/index.js";
import { createDurableObjectAtomicStore } from "../durable-objects/index.js";
import { checkRateLimit } from "../rate-limit.js";
import { sendEmailOTP, verifyEmailOTP } from "../providers/email-otp.js";
import { sendMagicLink, verifyMagicLink } from "../providers/magic-link.js";
import { gatelyAuth } from "../auth.js";
import { GatelyAuthError } from "../error.js";

const PARALLEL = 25;
let keySeq = 0;
const uniqueKey = (prefix: string) => `${prefix}:${Date.now()}:${keySeq++}`;

/** Run `fn` PARALLEL times at once and return each result or error code. */
async function inParallel<T>(fn: () => Promise<T>): Promise<Array<T | string>> {
  const settled = await Promise.allSettled(Array.from({ length: PARALLEL }, fn));
  return settled.map((r) =>
    r.status === "fulfilled"
      ? r.value
      : r.reason instanceof GatelyAuthError
        ? r.reason.code
        : String(r.reason)
  );
}

function baseOptions(overrides: Partial<GatelyAuthOptions> = {}): GatelyAuthOptions {
  return {
    secret: "test-secret-that-is-long-enough-for-signing",
    baseURL: "https://auth.example.com",
    db: createD1Adapter(env.AUTH_DB),
    kv: createKVStore(env.AUTH_KV),
    ...overrides,
  };
}

const testRequest = () => new Request("https://auth.example.com/auth/test");

it("runs inside the Workers runtime", () => {
  expect(navigator.userAgent).toBe("Cloudflare-Workers");
});

// ── Store contract, for every strongly consistent implementation ─────────────

const stores: Array<[string, () => AtomicStore]> = [
  ["D1", () => createD1AtomicStore(env.AUTH_DB)],
  ["Durable Object", () => createDurableObjectAtomicStore(env.AUTH_ATOMIC)],
  ["in-memory", () => createInMemoryAtomicStore()],
];

describe.each(stores)("%s atomic store", (_name, makeStore) => {
  it("puts, gets and takes a value", async () => {
    const store = makeStore();
    const key = uniqueKey("basic");
    await store.put(key, "hello", 60);
    expect(await store.get(key)).toBe("hello");
    expect(await store.take(key)).toBe("hello");
    expect(await store.get(key)).toBeNull();
    expect(await store.take(key)).toBeNull();
  });

  it("delete removes a value", async () => {
    const store = makeStore();
    const key = uniqueKey("delete");
    await store.put(key, "x", 60);
    await store.delete(key);
    expect(await store.get(key)).toBeNull();
  });

  it("gives a value to exactly one of many concurrent take() calls", async () => {
    const store = makeStore();
    const key = uniqueKey("take");
    await store.put(key, "one-time", 60);
    const results = await inParallel(() => store.take(key));
    expect(results.filter((r) => r === "one-time")).toHaveLength(1);
    expect(results.filter((r) => r === null)).toHaveLength(PARALLEL - 1);
  });

  it("counts every concurrent increment() exactly once", async () => {
    const store = makeStore();
    const key = uniqueKey("incr");
    const results = await inParallel(() => store.increment(key, 60));
    const counts = results.map((r) => (r as { count: number }).count).sort((a, b) => a - b);
    expect(counts).toEqual(Array.from({ length: PARALLEL }, (_, i) => i + 1));
    // All increments share the first one's expiry (a fixed window).
    const expiries = new Set(results.map((r) => (r as { expiresAt: number }).expiresAt));
    expect(expiries.size).toBe(1);
  });

  it("put() resets a counter", async () => {
    const store = makeStore();
    const key = uniqueKey("reset");
    await store.increment(key, 60);
    await store.increment(key, 60);
    await store.put(key, "v", 60);
    expect((await store.increment(key, 60)).count).toBe(1);
  });
});

describe("D1 atomic store expiry", () => {
  it("treats expired rows as missing and purges them", async () => {
    const store = createD1AtomicStore(env.AUTH_DB);
    const key = uniqueKey("expired");
    const past = Math.floor(Date.now() / 1000) - 10;
    await env.AUTH_DB.prepare(
      "INSERT INTO ga_atomic (key, value, count, expires_at) VALUES (?1, 'old', 7, ?2)"
    ).bind(key, past).run();

    expect(await store.get(key)).toBeNull();
    expect((await store.increment(key, 60)).count).toBe(1); // restarts the window

    const key2 = uniqueKey("expired");
    await env.AUTH_DB.prepare(
      "INSERT INTO ga_atomic (key, value, count, expires_at) VALUES (?1, 'old', 0, ?2)"
    ).bind(key2, past).run();
    expect(await store.take(key2)).toBeNull();

    const key3 = uniqueKey("expired");
    await env.AUTH_DB.prepare(
      "INSERT INTO ga_atomic (key, value, count, expires_at) VALUES (?1, 'old', 0, ?2)"
    ).bind(key3, past).run();
    expect(await purgeExpiredD1Atomic(env.AUTH_DB)).toBeGreaterThanOrEqual(1);
    const left = await env.AUTH_DB.prepare("SELECT COUNT(*) AS n FROM ga_atomic WHERE key = ?1")
      .bind(key3).first<{ n: number }>();
    expect(left?.n).toBe(0);
  });
});

describe("resolveAtomicStore", () => {
  it("defaults to D1 when db comes from createD1Adapter", async () => {
    const store = resolveAtomicStore(baseOptions());
    const key = uniqueKey("resolve");
    await store.put(key, "in-d1", 60);
    const row = await env.AUTH_DB.prepare("SELECT value FROM ga_atomic WHERE key = ?1")
      .bind(key).first<{ value: string }>();
    expect(row?.value).toBe("in-d1");
  });

  it("prefers an explicitly configured store", () => {
    const explicit = createInMemoryAtomicStore();
    expect(resolveAtomicStore(baseOptions({ atomic: explicit }))).toBe(explicit);
  });
});

// ── Security checks under concurrency ────────────────────────────────────────

describe("rate limiting", () => {
  it("lets exactly `max` of many parallel requests through", async () => {
    const store = createD1AtomicStore(env.AUTH_DB);
    const key = uniqueKey("ip");
    const results = await inParallel(() =>
      checkRateLimit(store, key, { window: 3600, max: 5 })
    );
    expect(results.filter((r) => r === "RATE_LIMIT_EXCEEDED")).toHaveLength(PARALLEL - 5);
  });

  it("returns 429 from the HTTP handler once the limit is reached", async () => {
    const auth = gatelyAuth(
      baseOptions({
        emailAndPassword: { enabled: true },
        rateLimit: { customRules: { "/sign-in/email": { window: 3600, max: 3 } } },
        logger: { disabled: true },
      })
    );
    const ip = `203.0.113.${keySeq++ % 250}`;
    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        auth.handler(
          new Request("https://auth.example.com/auth/sign-in/email", {
            method: "POST",
            headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip },
            body: JSON.stringify({ email: "nobody@example.com", password: "wrong-password" }),
          })
        )
      )
    );
    const limited = responses.filter((r) => r.status === 429);
    expect(limited).toHaveLength(7);
  });
});

describe("email OTP", () => {
  async function sendCode(options: GatelyAuthOptions, email: string, allowedAttempts = 5) {
    let code = "";
    const config = {
      allowedAttempts,
      sendOTP: async ({ otp }: { otp: string }) => {
        code = otp;
      },
    };
    await sendEmailOTP(email, "sign-in", config, options);
    return { code, config };
  }

  it("allows only `allowedAttempts` guesses, even when sent in parallel", async () => {
    const options = baseOptions();
    const email = `${uniqueKey("otp")}@example.com`.replace(/:/g, "-");
    const { code, config } = await sendCode(options, email);
    const wrong = code === "000000" ? "111111" : "000000";

    const results = await inParallel(() =>
      verifyEmailOTP(email, wrong, "sign-in", testRequest(), config, options)
    );
    expect(results.filter((r) => r === "OTP_INVALID")).toHaveLength(5);
    expect(results.filter((r) => r === "OTP_MAX_ATTEMPTS")).toHaveLength(PARALLEL - 5);

    // The real code is now burned too.
    await expect(
      verifyEmailOTP(email, code, "sign-in", testRequest(), config, options)
    ).rejects.toMatchObject({ code: "OTP_MAX_ATTEMPTS" });
  });

  it("signs in exactly once when the correct code is submitted in parallel", async () => {
    const options = baseOptions();
    const email = `${uniqueKey("otp")}@example.com`.replace(/:/g, "-");
    const { code, config } = await sendCode(options, email, 100);

    const results = await inParallel(() =>
      verifyEmailOTP(email, code, "sign-in", testRequest(), config, options)
    );
    const successes = results.filter((r) => typeof r === "object" && r !== null && "sessionToken" in r);
    expect(successes).toHaveLength(1);
    expect(results.filter((r) => r === "OTP_INVALID")).toHaveLength(PARALLEL - 1);
  });
});

describe("magic links", () => {
  it("can be redeemed only once, even when clicked in parallel", async () => {
    const options = baseOptions();
    const email = `${uniqueKey("ml")}@example.com`.replace(/:/g, "-");
    let token = "";
    const config = {
      sendMagicLink: async ({ token: t }: { token: string }) => {
        token = t;
      },
    };
    await sendMagicLink(email, undefined, config, options);

    const results = await inParallel(() => verifyMagicLink(token, testRequest(), config, options));
    const successes = results.filter((r) => typeof r === "object" && r !== null && "sessionToken" in r);
    expect(successes).toHaveLength(1);
    expect(results.filter((r) => r === "MAGIC_LINK_INVALID")).toHaveLength(PARALLEL - 1);
  });
});
