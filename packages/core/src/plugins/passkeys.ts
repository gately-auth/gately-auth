// ─────────────────────────────────────────────────────────────────────────────
// Passkeys Plugin — WebAuthn / FIDO2 authentication
// Stores credential public keys in Cloudflare D1 (ga_passkeys, migration 0003)
// and verifies every ceremony with @simplewebauthn/server: signature,
// challenge, origin, RP ID and signature counter.
// ─────────────────────────────────────────────────────────────────────────────

import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
  type RegistrationResponseJSON,
  type AuthenticationResponseJSON,
  type AuthenticatorTransport,
} from '@simplewebauthn/server';
import { isoBase64URL, isoUint8Array } from "@simplewebauthn/server/helpers";
import type { GatelyAuthPlugin, User } from '../types/index.js';
import { GatelyAuthError } from '../error.js';
import { generateId } from '../crypto/index.js';
import { createSession } from '../session.js';
import { setSessionCookie } from '../cookies.js';

export interface PasskeysPluginConfig {
  /**
   * Relying Party ID — typically your domain (e.g. "myapp.com").
   * Must match the domain the browser is on.
   */
  rpId: string;
  /**
   * Relying Party name — shown to user in biometric prompt.
   */
  rpName: string;
  /**
   * Allowed origins. Default: ['https://{rpId}']
   */
  origin?: string | string[];
  /**
   * Timeout for WebAuthn ceremony in milliseconds. Default: 60000
   */
  timeout?: number;
  /**
   * Require user verification (biometric or PIN), not just presence.
   * Default: false
   */
  requireUserVerification?: boolean;
}

interface StoredPasskey {
  id: string;
  userId: string;
  credentialId: string;
  publicKey: string;
  counter: number;
  transports: string | null;
}

/** Public keys are stored as "cose:<base64url>". Rows from the old plugin
 *  stored the attestation object instead and can't be verified. */
const KEY_PREFIX = 'cose:';
const CHALLENGE_TTL = 300; // seconds

/**
 * Passkeys Plugin
 *
 * Enables passwordless biometric authentication using WebAuthn/FIDO2.
 * Requires the ga_passkeys table (migration 0003).
 *
 * Adds these endpoints:
 *   POST /auth/passkeys/register/options     — registration options (signed in)
 *   POST /auth/passkeys/register/verify      — verify and save the passkey
 *   POST /auth/passkeys/authenticate/options — authentication options + challengeId
 *   POST /auth/passkeys/authenticate/verify  — verify and sign in
 *
 * Frontend: use @simplewebauthn/browser. Pass the options responses to
 * startRegistration({ optionsJSON }) / startAuthentication({ optionsJSON }),
 * then POST the result (plus `challengeId` when authenticating) to verify.
 *
 * @example
 * ```ts
 * import { passkeysPlugin } from '@gately/auth-core/plugins'
 *
 * const auth = gatelyAuth({
 *   plugins: [passkeysPlugin({ rpId: 'myapp.com', rpName: 'My App' })],
 * })
 * ```
 */
export function passkeysPlugin(config: PasskeysPluginConfig): GatelyAuthPlugin {
  const timeout = config.timeout ?? 60_000;
  const origins = config.origin
    ? (Array.isArray(config.origin) ? config.origin : [config.origin])
    : [`https://${config.rpId}`];
  const requireUserVerification = config.requireUserVerification ?? false;

  const parseTransports = (raw: string | null): AuthenticatorTransport[] | undefined => {
    if (!raw) return undefined;
    try {
      return JSON.parse(raw) as AuthenticatorTransport[];
    } catch {
      return undefined;
    }
  };

  const readJSON = async <T>(request: Request): Promise<T> => {
    try {
      return (await request.json()) as T;
    } catch {
      throw new GatelyAuthError('BAD_REQUEST', 'Invalid JSON body');
    }
  };

  return {
    id: 'passkeys',
    name: 'Passkeys (WebAuthn)',

    schema: {
      passkeys: {
        modelName: 'passkey',
        fields: {
          id: { type: 'string', required: true },
          userId: { type: 'string', required: true },
          credentialId: { type: 'string', required: true, unique: true },
          publicKey: { type: 'string', required: true },
          counter: { type: 'number', required: true },
          deviceType: { type: 'string', required: false },
          backedUp: { type: 'boolean', required: false },
          transports: { type: 'string', required: false },
          createdAt: { type: 'date', required: true },
          lastUsedAt: { type: 'date', required: false },
        },
      },
    },

    endpoints: {
      // ── Registration options (must be signed in) ───────────────────────────
      '/passkeys/register/options': async ({ request, session, db, atomic }) => {
        if (request.method !== 'POST') throw new GatelyAuthError('METHOD_NOT_ALLOWED');
        if (!session) throw new GatelyAuthError('UNAUTHORIZED');

        const existing = await db.findMany<StoredPasskey>({
          model: 'passkey',
          where: [{ field: 'userId', value: session.user.id }],
        });

        const options = await generateRegistrationOptions({
          rpName: config.rpName,
          rpID: config.rpId,
          userName: session.user.email,
          userDisplayName: session.user.name ?? session.user.email,
          userID: isoUint8Array.fromUTF8String(session.user.id),
          timeout,
          attestationType: 'none',
          excludeCredentials: existing.map((p) => ({
            id: p.credentialId,
            transports: parseTransports(p.transports),
          })),
          authenticatorSelection: {
            residentKey: 'preferred',
            userVerification: requireUserVerification ? 'required' : 'preferred',
          },
        });

        await atomic.put(`passkey:register:${session.user.id}`, options.challenge, CHALLENGE_TTL);
        return Response.json(options);
      },

      // ── Verify registration and save the passkey ───────────────────────────
      '/passkeys/register/verify': async ({ request, session, db, atomic }) => {
        if (request.method !== 'POST') throw new GatelyAuthError('METHOD_NOT_ALLOWED');
        if (!session) throw new GatelyAuthError('UNAUTHORIZED');

        const response = await readJSON<RegistrationResponseJSON>(request);
        const expectedChallenge = await atomic.take(`passkey:register:${session.user.id}`);
        if (!expectedChallenge) {
          throw new GatelyAuthError('VERIFICATION_TOKEN_EXPIRED', 'Registration challenge expired');
        }

        let verification;
        try {
          verification = await verifyRegistrationResponse({
            response,
            expectedChallenge,
            expectedOrigin: origins,
            expectedRPID: config.rpId,
            requireUserVerification,
          });
        } catch {
          throw new GatelyAuthError('INVALID_CREDENTIALS', 'Passkey registration could not be verified');
        }
        if (!verification.verified) {
          throw new GatelyAuthError('INVALID_CREDENTIALS', 'Passkey registration could not be verified');
        }

        const { credential, credentialDeviceType, credentialBackedUp } = verification.registrationInfo;

        const duplicate = await db.findOne<StoredPasskey>({
          model: 'passkey',
          where: [{ field: 'credentialId', value: credential.id }],
        });
        if (duplicate) throw new GatelyAuthError('BAD_REQUEST', 'Passkey already registered');

        await db.create({
          model: 'passkey',
          data: {
            id: generateId(),
            userId: session.user.id,
            credentialId: credential.id,
            publicKey: KEY_PREFIX + isoBase64URL.fromBuffer(credential.publicKey),
            counter: credential.counter,
            deviceType: credentialDeviceType,
            backedUp: credentialBackedUp,
            transports: JSON.stringify(credential.transports ?? []),
            createdAt: new Date(),
          },
        });

        return Response.json({ verified: true });
      },

      // ── Authentication options ─────────────────────────────────────────────
      '/passkeys/authenticate/options': async ({ request, atomic }) => {
        if (request.method !== 'POST') throw new GatelyAuthError('METHOD_NOT_ALLOWED');

        // No allowCredentials: the browser offers any passkey it holds for
        // this RP (discoverable credentials), so no email is needed.
        const options = await generateAuthenticationOptions({
          rpID: config.rpId,
          timeout,
          userVerification: requireUserVerification ? 'required' : 'preferred',
        });

        const challengeId = generateId();
        await atomic.put(`passkey:auth:${challengeId}`, options.challenge, CHALLENGE_TTL);
        return Response.json({ ...options, challengeId });
      },

      // ── Verify authentication and sign in ──────────────────────────────────
      '/passkeys/authenticate/verify': async ({ request, db, atomic, options }) => {
        if (request.method !== 'POST') throw new GatelyAuthError('METHOD_NOT_ALLOWED');

        const body = await readJSON<AuthenticationResponseJSON & { challengeId?: string }>(request);
        const { challengeId, ...response } = body;
        if (!challengeId || typeof response.id !== 'string') {
          throw new GatelyAuthError('BAD_REQUEST', 'challengeId and a passkey response are required');
        }

        // One-time challenge: redeemed here whether or not verification passes.
        const expectedChallenge = await atomic.take(`passkey:auth:${challengeId}`);
        if (!expectedChallenge) {
          throw new GatelyAuthError('VERIFICATION_TOKEN_EXPIRED', 'Authentication challenge expired');
        }

        const cred = await db.findOne<StoredPasskey>({
          model: 'passkey',
          where: [{ field: 'credentialId', value: response.id }],
        });
        if (!cred) throw new GatelyAuthError('INVALID_CREDENTIALS', 'Passkey not recognised');
        if (!cred.publicKey.startsWith(KEY_PREFIX)) {
          // Saved by the old plugin, which didn't store the public key.
          throw new GatelyAuthError('INVALID_CREDENTIALS', 'This passkey must be registered again');
        }

        let verification;
        try {
          verification = await verifyAuthenticationResponse({
            response,
            expectedChallenge,
            expectedOrigin: origins,
            expectedRPID: config.rpId,
            requireUserVerification,
            credential: {
              id: cred.credentialId,
              publicKey: isoBase64URL.toBuffer(cred.publicKey.slice(KEY_PREFIX.length)),
              counter: cred.counter,
              transports: parseTransports(cred.transports),
            },
          });
        } catch {
          throw new GatelyAuthError('INVALID_CREDENTIALS', 'Passkey could not be verified');
        }
        if (!verification.verified) {
          throw new GatelyAuthError('INVALID_CREDENTIALS', 'Passkey could not be verified');
        }

        const user = await db.findOne<User>({
          model: 'user',
          where: [{ field: 'id', value: cred.userId }],
        });
        if (!user) throw new GatelyAuthError('USER_NOT_FOUND');

        await db.update({
          model: 'passkey',
          where: [{ field: 'id', value: cred.id }],
          data: { counter: verification.authenticationInfo.newCounter, lastUsedAt: new Date() },
        });

        const { token } = await createSession(user.id, request, db, options.session);

        const headers = new Headers({ 'Content-Type': 'application/json' });
        await setSessionCookie(headers, token, options.secret, {
          ...(options.cookies ?? {}),
          ...(options.session?.expiresIn !== undefined ? { expiresIn: options.session.expiresIn } : {}),
        });
        headers.set('Set-Auth-Token', token);

        return new Response(JSON.stringify({ verified: true, user }), { status: 200, headers });
      },
    },
  };
}
