// ─────────────────────────────────────────────────────────────────────────────
// Plugin tests — admin, username and Turnstile, through the HTTP handler in
// workerd with the plugin migrations applied to D1.
// ─────────────────────────────────────────────────────────────────────────────

import { env } from "cloudflare:test";
import { describe, it, expect, vi, afterEach } from "vitest";
import { gatelyAuth } from "../auth.js";
import { createD1Adapter, createKVStore } from "../adapters/index.js";
import { adminPlugin, usernamePlugin, turnstilePlugin } from "../plugins/index.js";
import type { GatelyAuthPlugin } from "../types/index.js";

const ORIGIN = "https://auth.example.com";
const ADMIN_KEY = "admin-secret-for-tests";

function makeAuth(plugins: GatelyAuthPlugin[]) {
  return gatelyAuth({
    secret: "test-secret-that-is-long-enough-for-signing",
    baseURL: ORIGIN,
    db: createD1Adapter(env.AUTH_DB),
    kv: createKVStore(env.AUTH_KV),
    emailAndPassword: { enabled: true },
    rateLimit: { enabled: false },
    plugins,
    logger: { disabled: true },
  });
}

type Auth = ReturnType<typeof makeAuth>;

function call(auth: Auth, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  return auth.handler(
    new Request(`${ORIGIN}/auth${path}`, {
      method,
      headers: { "Content-Type": "application/json", Origin: ORIGIN, ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
  );
}

let seq = 0;
const email = () => `plugin-${Date.now()}-${seq++}@example.com`;
const PASSWORD = "correct-horse-battery";

// ── Admin ─────────────────────────────────────────────────────────────────────

describe("admin plugin", () => {
  const auth = makeAuth([adminPlugin({ adminSecret: ADMIN_KEY })]);
  const admin = { "X-Admin-Key": ADMIN_KEY };

  it("rejects requests without the admin key", async () => {
    expect((await call(auth, "GET", "/admin/users")).status).toBe(401);
    expect((await call(auth, "GET", "/admin/users", undefined, { "X-Admin-Key": "wrong" })).status).toBe(401);
  });

  it("bans a user: their session stops working and they can't sign in again", async () => {
    const address = email();
    const signUp = await call(auth, "POST", "/sign-up/email", { email: address, password: PASSWORD });
    expect(signUp.status).toBe(201);
    const token = signUp.headers.get("Set-Auth-Token")!;
    const userId = ((await signUp.json()) as { user: { id: string } }).user.id;

    const before = await call(auth, "GET", "/session", undefined, { Authorization: `Bearer ${token}` });
    expect(((await before.json()) as { user: unknown }).user).not.toBeNull();

    const ban = await call(auth, "POST", `/admin/users/${userId}/ban`, {}, admin);
    expect(ban.status).toBe(200);
    expect(((await ban.json()) as { user: { accountDisabled: boolean } }).user.accountDisabled).toBe(true);

    const after = await call(auth, "GET", "/session", undefined, { Authorization: `Bearer ${token}` });
    expect(((await after.json()) as { user: unknown }).user).toBeNull();

    const signIn = await call(auth, "POST", "/sign-in/email", { email: address, password: PASSWORD });
    expect(signIn.status).toBe(403);
    expect(((await signIn.json()) as { error: { code: string } }).error.code).toBe("ACCOUNT_DISABLED");

    const unban = await call(auth, "POST", `/admin/users/${userId}/unban`, {}, admin);
    expect(unban.status).toBe(200);
    const again = await call(auth, "POST", "/sign-in/email", { email: address, password: PASSWORD });
    expect(again.status).toBe(200);
  });

  it("revokes a user's sessions", async () => {
    const signUp = await call(auth, "POST", "/sign-up/email", { email: email(), password: PASSWORD });
    const token = signUp.headers.get("Set-Auth-Token")!;
    const userId = ((await signUp.json()) as { user: { id: string } }).user.id;

    const res = await call(auth, "DELETE", `/admin/users/${userId}/sessions`, undefined, admin);
    expect(res.status).toBe(200);
    const session = await call(auth, "GET", "/session", undefined, { Authorization: `Bearer ${token}` });
    expect(((await session.json()) as { user: unknown }).user).toBeNull();
  });
});

// ── Username ──────────────────────────────────────────────────────────────────

describe("username plugin", () => {
  const auth = makeAuth([usernamePlugin()]);

  it("validates, normalises and saves the username at sign-up", async () => {
    const name = `User_${seq++}${Date.now() % 100000}`;
    const res = await call(auth, "POST", "/sign-up/email", { email: email(), password: PASSWORD, username: name });
    expect(res.status).toBe(201);
    const user = ((await res.json()) as { user: { id: string; username: string } }).user;
    expect(user.username).toBe(name.toLowerCase());

    const row = await env.AUTH_DB.prepare("SELECT username FROM ga_users WHERE id = ?1")
      .bind(user.id).first<{ username: string }>();
    expect(row?.username).toBe(name.toLowerCase());

    const taken = await call(auth, "POST", "/sign-up/email", { email: email(), password: PASSWORD, username: name });
    expect(taken.status).toBe(400);
    expect(JSON.stringify(await taken.json())).toContain("already taken");

    const check = await call(auth, "GET", `/username/check?username=${name}`);
    expect(await check.json()).toMatchObject({ available: false });
  });

  it("rejects an invalid username before creating the account", async () => {
    const address = email();
    const res = await call(auth, "POST", "/sign-up/email", { email: address, password: PASSWORD, username: "a b!" });
    expect(res.status).toBe(400);
    const row = await env.AUTH_DB.prepare("SELECT id FROM ga_users WHERE email = ?1").bind(address).first();
    expect(row).toBeNull();
  });

  it("lets users sign up without a username when it's optional", async () => {
    const res = await call(auth, "POST", "/sign-up/email", { email: email(), password: PASSWORD });
    expect(res.status).toBe(201);
  });
});

// ── Turnstile ─────────────────────────────────────────────────────────────────

describe("turnstile plugin", () => {
  const auth = makeAuth([turnstilePlugin({ secretKey: "turnstile-secret" })]);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const mockSiteverify = (success: boolean) =>
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json(success ? { success: true } : { success: false, "error-codes": ["invalid-input-response"] })
    );

  it("blocks sign-up without a Turnstile token", async () => {
    const address = email();
    const res = await call(auth, "POST", "/sign-up/email", { email: address, password: PASSWORD });
    expect(res.status).toBe(400);
    const row = await env.AUTH_DB.prepare("SELECT id FROM ga_users WHERE email = ?1").bind(address).first();
    expect(row).toBeNull();
  });

  it("blocks sign-up when Cloudflare rejects the token", async () => {
    const siteverify = mockSiteverify(false);
    const res = await call(auth, "POST", "/sign-up/email", {
      email: email(),
      password: PASSWORD,
      "cf-turnstile-response": "bad-token",
    });
    expect(res.status).toBe(403);
    expect(siteverify).toHaveBeenCalledOnce();
  });

  it("allows sign-up when Cloudflare accepts the token", async () => {
    mockSiteverify(true);
    const res = await call(auth, "POST", "/sign-up/email", {
      email: email(),
      password: PASSWORD,
      "cf-turnstile-response": "good-token",
    });
    expect(res.status).toBe(201);
  });
});

// ── Routing ───────────────────────────────────────────────────────────────────

describe("plugin routing", () => {
  it("returns plugin errors as error responses, not crashes", async () => {
    const auth = makeAuth([adminPlugin({ adminSecret: ADMIN_KEY })]);
    const res = await call(auth, "POST", "/admin/users/someone/ban", {});
    expect(res.status).toBe(401);
  });

  it("runs after-hooks with the response body", async () => {
    const seen: Array<{ path: string; body: unknown }> = [];
    const auth = makeAuth([
      {
        id: "spy",
        hooks: {
          after: [
            {
              matcher: () => true,
              handler: async (ctx) => {
                seen.push({ path: ctx.path, body: ctx.body });
              },
            },
          ],
        },
      },
    ]);
    await call(auth, "POST", "/sign-in/email", { email: "nobody@example.com", password: "wrong-password" });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.path).toBe("/sign-in/email");
    expect(JSON.stringify(seen[0]!.body)).toContain("error");
  });
});
