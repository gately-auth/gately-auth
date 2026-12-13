// ─────────────────────────────────────────────────────────────────────────────
// Durable Object atomic store
//
// An alternative to the D1 atomic store for high-traffic apps: each key gets
// its own Durable Object, close to where it's used, and a Durable Object runs
// one request at a time, so every operation below is atomic. Expired keys
// are removed by an alarm.
//
// Setup:
//   // worker.ts
//   export { GatelyAtomicStore } from "@gately/auth-core/durable-objects";
//   import { createDurableObjectAtomicStore } from "@gately/auth-core/durable-objects";
//   gatelyAuth({ ..., atomic: createDurableObjectAtomicStore(env.AUTH_ATOMIC) })
//
//   # wrangler.toml
//   [[durable_objects.bindings]]
//   name = "AUTH_ATOMIC"
//   class_name = "GatelyAtomicStore"
//   [[migrations]]
//   tag = "gately-atomic-v1"
//   new_sqlite_classes = ["GatelyAtomicStore"]
//
// This entry point imports "cloudflare:workers", so it only loads in Workers.
// ─────────────────────────────────────────────────────────────────────────────

import { DurableObject } from "cloudflare:workers";
import type { AtomicStore } from "../types/index.js";

interface Entry {
  value: string | null;
  count: number;
  /** unix seconds */
  expiresAt: number;
}

const ENTRY = "entry";
const nowSeconds = () => Math.floor(Date.now() / 1000);

export class GatelyAtomicStore extends DurableObject {
  private async live(): Promise<Entry | undefined> {
    const entry = await this.ctx.storage.get<Entry>(ENTRY);
    if (entry && entry.expiresAt <= nowSeconds()) {
      await this.ctx.storage.deleteAll();
      return undefined;
    }
    return entry;
  }

  private async save(entry: Entry): Promise<void> {
    await this.ctx.storage.put(ENTRY, entry);
    await this.ctx.storage.setAlarm(entry.expiresAt * 1000);
  }

  async put(value: string, ttl: number): Promise<void> {
    await this.save({ value, count: 0, expiresAt: nowSeconds() + ttl });
  }

  async get(): Promise<string | null> {
    return (await this.live())?.value ?? null;
  }

  async take(): Promise<string | null> {
    const entry = await this.live();
    await this.ctx.storage.deleteAll();
    return entry?.value ?? null;
  }

  async increment(ttl: number): Promise<{ count: number; expiresAt: number }> {
    const entry = await this.live();
    const next: Entry = entry
      ? { ...entry, count: entry.count + 1 }
      : { value: null, count: 1, expiresAt: nowSeconds() + ttl };
    if (entry) await this.ctx.storage.put(ENTRY, next);
    else await this.save(next);
    return { count: next.count, expiresAt: next.expiresAt };
  }

  async remove(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }

  override async alarm(): Promise<void> {
    const entry = await this.ctx.storage.get<Entry>(ENTRY);
    if (!entry || entry.expiresAt <= nowSeconds()) {
      await this.ctx.storage.deleteAll();
    } else {
      // The key was rewritten with a later expiry; check again then.
      await this.ctx.storage.setAlarm(entry.expiresAt * 1000);
    }
  }
}

export function createDurableObjectAtomicStore(
  namespace: DurableObjectNamespace<GatelyAtomicStore>
): AtomicStore {
  const stub = (key: string) => namespace.get(namespace.idFromName(key));

  return {
    put: (key, value, ttl) => stub(key).put(value, ttl),
    get: (key) => stub(key).get(),
    take: (key) => stub(key).take(),
    increment: (key, ttl) => stub(key).increment(ttl),
    delete: (key) => stub(key).remove(),
  };
}
