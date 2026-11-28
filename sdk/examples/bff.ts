// Single-process development example. Use a shared, encrypted store in production.
import { createBFF } from "../server/src";
import type { SessionStore } from "../server/src";

const records = new Map<string, { value: Awaited<ReturnType<SessionStore["get"]>>; expires: number }>();
const locks = new Map<string, Promise<unknown>>();
const store: SessionStore = {
  async get(key) { const record = records.get(key); if (record && record.expires > Date.now()) return record.value; records.delete(key); },
  async set(key, value, ttl) { records.set(key, { value, expires: Date.now() + ttl * 1000 }); },
  async delete(key) { records.delete(key); },
  async withLock(key, work) {
    const previous = locks.get(key) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(work);
    locks.set(key, next);
    try { return await next; } finally { if (locks.get(key) === next) locks.delete(key); }
  },
};
function required(name: string) { const value = process.env[name]; if (!value) throw new Error(`Missing ${name}`); return value; }
const appOrigin = process.env.APP_ORIGIN ?? "http://localhost:3000";
const bff = createBFF({
  baseUrl: required("GATEWAY_URL"), clientId: required("GATEWAY_CLIENT_ID"), clientSecret: required("GATEWAY_CLIENT_SECRET"),
  appOrigin, redirectUri: appOrigin + "/newapi/callback", store,
});
Bun.serve({ port: Number(new URL(appOrigin).port || 3000), fetch: request => bff.handle(request) });
