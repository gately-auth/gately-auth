import type { D1Migration } from "@cloudflare/vitest-pool-workers";
import type { GatelyAtomicStore } from "../durable-objects/index.js";

declare global {
  namespace Cloudflare {
    interface Env {
      AUTH_DB: D1Database;
      AUTH_KV: KVNamespace;
      AUTH_ATOMIC: DurableObjectNamespace<GatelyAtomicStore>;
      TEST_MIGRATIONS: D1Migration[];
    }
  }
}
