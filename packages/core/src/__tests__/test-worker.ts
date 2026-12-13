// Entry worker for the test runtime: exports the Durable Object class so the
// AUTH_ATOMIC binding has something to point at.
export { GatelyAtomicStore } from "../durable-objects/index.js";

export default {
  async fetch(): Promise<Response> {
    return new Response("gately-auth test worker");
  },
};
