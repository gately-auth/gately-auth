// ─────────────────────────────────────────────────────────────────────────────
// Passkeys plugin tests — a software authenticator (real P-256 keys, real
// CBOR/COSE encoding and ECDSA signatures) drives the full HTTP flow inside
// workerd, and forged or replayed responses must be rejected.
// ─────────────────────────────────────────────────────────────────────────────

import { env } from "cloudflare:test";
import { describe, it, expect, beforeAll } from "vitest";
import { encodeCBOR, type CBORType } from "@levischuck/tiny-cbor";
import { gatelyAuth } from "../auth.js";
import { createD1Adapter, createKVStore } from "../adapters/index.js";
import { passkeysPlugin } from "../plugins/passkeys.js";

const RP_ID = "auth.example.com";
const ORIGIN = `https://${RP_ID}`;
const BASE = `${ORIGIN}/auth`;

// ── Encoding helpers ──────────────────────────────────────────────────────────

const b64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const fromB64url = (s: string): Uint8Array =>
  Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
};

const sha256 = async (data: Uint8Array) => new Uint8Array(await crypto.subtle.digest("SHA-256", data));

const uint32BE = (n: number) => new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]);

/** WebCrypto returns ECDSA signatures as raw r||s; WebAuthn uses DER. */
function rawToDer(raw: Uint8Array): Uint8Array {
  const int = (bytes: Uint8Array) => {
    let i = 0;
    while (i < bytes.length - 1 && bytes[i] === 0) i++;
    let v: Uint8Array = bytes.slice(i);
    if (v[0]! & 0x80) v = concat(new Uint8Array([0]), v);
    return concat(new Uint8Array([0x02, v.length]), v);
  };
  const body = concat(int(raw.slice(0, 32)), int(raw.slice(32)));
  return concat(new Uint8Array([0x30, body.length]), body);
}

// ── Software authenticator ────────────────────────────────────────────────────

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;

class SoftAuthenticator {
  credentialId = crypto.getRandomValues(new Uint8Array(16));
  counter = 0;
  private constructor(private keys: CryptoKeyPair) {}

  static async create(): Promise<SoftAuthenticator> {
    const keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    return new SoftAuthenticator(keys);
  }

  get id() {
    return b64url(this.credentialId);
  }

  private async coseKey(): Promise<Uint8Array> {
    const jwk = (await crypto.subtle.exportKey("jwk", this.keys.publicKey)) as JsonWebKey;
    return encodeCBOR(
      new Map<number, CBORType>([
        [1, 2], // kty: EC2
        [3, -7], // alg: ES256
        [-1, 1], // crv: P-256
        [-2, fromB64url(jwk.x!)],
        [-3, fromB64url(jwk.y!)],
      ])
    );
  }

  private clientData(type: string, challenge: string, origin: string) {
    return new TextEncoder().encode(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  }

  async register(challenge: string, { origin = ORIGIN } = {}) {
    const clientDataJSON = this.clientData("webauthn.create", challenge, origin);
    const authData = concat(
      await sha256(new TextEncoder().encode(RP_ID)),
      new Uint8Array([FLAG_UP | FLAG_UV | FLAG_AT]),
      uint32BE(this.counter),
      new Uint8Array(16), // AAGUID
      new Uint8Array([0, this.credentialId.length]),
      this.credentialId,
      await this.coseKey()
    );
    const attestationObject = encodeCBOR(
      new Map<string, CBORType>([
        ["fmt", "none"],
        ["attStmt", new Map()],
        ["authData", authData],
      ])
    );
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key",
      response: {
        clientDataJSON: b64url(clientDataJSON),
        attestationObject: b64url(attestationObject),
        transports: ["internal"],
      },
      clientExtensionResults: {},
    };
  }

  async authenticate(
    challenge: string,
    { origin = ORIGIN, signWith, counter }: { origin?: string; signWith?: CryptoKey; counter?: number } = {}
  ) {
    this.counter = counter ?? this.counter + 1;
    const clientDataJSON = this.clientData("webauthn.get", challenge, origin);
    const authData = concat(
      await sha256(new TextEncoder().encode(RP_ID)),
      new Uint8Array([FLAG_UP | FLAG_UV]),
      uint32BE(this.counter)
    );
    const signed = concat(authData, await sha256(clientDataJSON));
    const raw = new Uint8Array(
      await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signWith ?? this.keys.privateKey, signed)
    );
    return {
      id: this.id,
      rawId: this.id,
      type: "public-key",
      response: {
        clientDataJSON: b64url(clientDataJSON),
        authenticatorData: b64url(authData),
        signature: b64url(rawToDer(raw)),
      },
      clientExtensionResults: {},
    };
  }
}

// ── Test app ──────────────────────────────────────────────────────────────────

const auth = gatelyAuth({
  secret: "test-secret-that-is-long-enough-for-signing",
  baseURL: ORIGIN,
  db: createD1Adapter(env.AUTH_DB),
  kv: createKVStore(env.AUTH_KV),
  emailAndPassword: { enabled: true },
  rateLimit: { enabled: false },
  plugins: [passkeysPlugin({ rpId: RP_ID, rpName: "Test App" })],
  logger: { disabled: true },
});

const post = (path: string, body: unknown, token?: string) =>
  auth.handler(
    new Request(`${BASE}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: ORIGIN,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    })
  );

let seq = 0;
async function signUp(): Promise<{ token: string; userId: string }> {
  const res = await post("/sign-up/email", {
    email: `passkey-${Date.now()}-${seq++}@example.com`,
    password: "correct-horse-battery",
    name: "Passkey User",
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { user: { id: string } };
  return { token: res.headers.get("Set-Auth-Token")!, userId: body.user.id };
}

async function registerPasskey(token: string, authenticator: SoftAuthenticator) {
  const optionsRes = await post("/passkeys/register/options", {}, token);
  expect(optionsRes.status).toBe(200);
  const options = (await optionsRes.json()) as { challenge: string; rp: { id: string } };
  expect(options.rp.id).toBe(RP_ID);
  return post("/passkeys/register/verify", await authenticator.register(options.challenge), token);
}

async function authOptions(): Promise<{ challenge: string; challengeId: string }> {
  const res = await post("/passkeys/authenticate/options", {});
  expect(res.status).toBe(200);
  return (await res.json()) as { challenge: string; challengeId: string };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("passkeys plugin", () => {
  let user: { token: string; userId: string };
  let authenticator: SoftAuthenticator;

  beforeAll(async () => {
    user = await signUp();
    authenticator = await SoftAuthenticator.create();
    const res = await registerPasskey(user.token, authenticator);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ verified: true });
  });

  it("stores the COSE public key, not the attestation object", async () => {
    const row = await env.AUTH_DB.prepare("SELECT public_key, user_id FROM ga_passkeys WHERE credential_id = ?1")
      .bind(authenticator.id).first<{ public_key: string; user_id: string }>();
    expect(row?.user_id).toBe(user.userId);
    expect(row?.public_key.startsWith("cose:")).toBe(true);
  });

  it("requires a session to register", async () => {
    const res = await post("/passkeys/register/options", {});
    expect(res.status).toBe(401);
  });

  it("signs in with a correctly signed response", async () => {
    const { challenge, challengeId } = await authOptions();
    const res = await post("/passkeys/authenticate/verify", {
      ...(await authenticator.authenticate(challenge)),
      challengeId,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { verified: boolean; user: { id: string } };
    expect(body.user.id).toBe(user.userId);
    expect(res.headers.get("Set-Auth-Token")).toBeTruthy();
    expect(res.headers.get("Set-Cookie")).toBeTruthy();
  });

  it("rejects a response signed with a different key", async () => {
    const attackerKeys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const { challenge, challengeId } = await authOptions();
    const forged = await authenticator.authenticate(challenge, { signWith: attackerKeys.privateKey });
    const res = await post("/passkeys/authenticate/verify", { ...forged, challengeId });
    expect(res.status).toBe(401);
    expect(res.headers.get("Set-Auth-Token")).toBeNull();
  });

  it("rejects a response that answers a different challenge", async () => {
    const { challengeId } = await authOptions();
    const other = await authOptions();
    const res = await post("/passkeys/authenticate/verify", {
      ...(await authenticator.authenticate(other.challenge)),
      challengeId,
    });
    expect(res.status).toBe(401);
  });

  it("rejects a response from another origin", async () => {
    const { challenge, challengeId } = await authOptions();
    const res = await post("/passkeys/authenticate/verify", {
      ...(await authenticator.authenticate(challenge, { origin: "https://evil.example" })),
      challengeId,
    });
    expect(res.status).toBe(401);
  });

  it("uses each challenge only once", async () => {
    const { challenge, challengeId } = await authOptions();
    const assertion = await authenticator.authenticate(challenge);
    expect((await post("/passkeys/authenticate/verify", { ...assertion, challengeId })).status).toBe(200);
    const replay = await post("/passkeys/authenticate/verify", { ...assertion, challengeId });
    expect(replay.status).toBe(400);
  });

  it("rejects a signature counter that went backwards (cloned authenticator)", async () => {
    const first = await authOptions();
    const ok = await post("/passkeys/authenticate/verify", {
      ...(await authenticator.authenticate(first.challenge, { counter: 1000 })),
      challengeId: first.challengeId,
    });
    expect(ok.status).toBe(200);
    const second = await authOptions();
    const cloned = await post("/passkeys/authenticate/verify", {
      ...(await authenticator.authenticate(second.challenge, { counter: 5 })),
      challengeId: second.challengeId,
    });
    expect(cloned.status).toBe(401);
  });

  it("rejects an unknown passkey", async () => {
    const stranger = await SoftAuthenticator.create();
    const { challenge, challengeId } = await authOptions();
    const res = await post("/passkeys/authenticate/verify", {
      ...(await stranger.authenticate(challenge)),
      challengeId,
    });
    expect(res.status).toBe(401);
  });

  it("rejects passkeys saved by the old plugin and asks for re-registration", async () => {
    const legacy = await SoftAuthenticator.create();
    await env.AUTH_DB.prepare(
      `INSERT INTO ga_passkeys (id, user_id, credential_id, public_key, counter, created_at)
       VALUES (?1, ?2, ?3, 'o2NmbXRkbm9uZQ', 0, ?4)`
    ).bind(`legacy-${seq++}`, user.userId, legacy.id, Math.floor(Date.now() / 1000)).run();

    const { challenge, challengeId } = await authOptions();
    const res = await post("/passkeys/authenticate/verify", {
      ...(await legacy.authenticate(challenge)),
      challengeId,
    });
    expect(res.status).toBe(401);
    expect(JSON.stringify(await res.json())).toContain("registered again");
  });

  it("rejects a registration answering the wrong challenge", async () => {
    const other = await signUp();
    await post("/passkeys/register/options", {}, other.token);
    const fresh = await SoftAuthenticator.create();
    const res = await post("/passkeys/register/verify", await fresh.register("d3JvbmctY2hhbGxlbmdl"), other.token);
    expect(res.status).toBe(401);
  });
});
