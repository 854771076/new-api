import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { OAuthClient, createBFF, createServerClient, NewAPIError, openWebSocket, readSSE } from "../server/src";
import type { BFFSession, SessionStore, AuthorizationTransaction } from "../server/src";
import { createBrowserClient } from "../client/src";
import { base64URL } from "../shared/oauth";
import { gatewayURL } from "../shared/types";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

let gateway: ReturnType<typeof Bun.serve>, issuer: string;
let signingKey: Awaited<ReturnType<typeof generateKeyPair>>;
const codes = new Map<string, { nonce: string; challenge: string; redirect: string }>();
let exchanges = 0, rotations = 0, submissions = 0;
let tokenNonceOverride: string | undefined;
let initialExpiresIn = 3600;
let rejectRefresh = false, queuedReads = 0;
beforeAll(async () => {
  signingKey = await generateKeyPair("RS256");
  const jwk = { ...await exportJWK(signingKey.publicKey), kid: "test-key", alg: "RS256", use: "sig" };
  gateway = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/.well-known/openid-configuration") return Response.json({ issuer, ...Object.fromEntries(Object.entries({ authorization_endpoint: "authorize", token_endpoint: "token", userinfo_endpoint: "userinfo", jwks_uri: "jwks", end_session_endpoint: "logout", revocation_endpoint: "revoke", introspection_endpoint: "introspect" }).map(([k, v]) => [k, issuer + "/oauth/" + v])) });
    if (url.pathname === "/oauth/jwks") return Response.json({ keys: [jwk] });
    if (url.pathname === "/oauth/token") {
      const body = new URLSearchParams(await request.text());
      if (body.get("grant_type") === "refresh_token") {
        rotations++;
        if (rejectRefresh) return Response.json({ error: "invalid_grant" }, { status: 400 });
        return Response.json({ access_token: "renewed", refresh_token: "rotated", token_type: "Bearer", expires_in: 3600, scope: "openid api:read api:write" });
      }
      exchanges++;
      const code = codes.get(body.get("code") ?? ""); codes.delete(body.get("code") ?? "");
      const digest = base64URL(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body.get("code_verifier") ?? ""))));
      if (!code || digest !== code.challenge || body.get("redirect_uri") !== code.redirect) return Response.json({ error: "invalid_grant" }, { status: 400 });
      const idToken = await new SignJWT({ nonce: tokenNonceOverride ?? code.nonce }).setProtectedHeader({ alg: "RS256", kid: "test-key" }).setIssuer(issuer).setAudience("client").setSubject("user-1").setIssuedAt().setExpirationTime("5m").sign(signingKey.privateKey);
      return Response.json({ access_token: "initial", refresh_token: "refresh", id_token: idToken, token_type: "Bearer", expires_in: initialExpiresIn, scope: "openid api:read api:write" });
    }
    if (url.pathname === "/oauth/revoke") return new Response(null, { status: 200 });
    if (!request.headers.get("authorization")?.startsWith("Bearer ")) return Response.json({ error: "invalid_token" }, { status: 401 });
    if (url.pathname === "/oauth/userinfo") return Response.json({ sub: "user-1", app_quota: 500 });
    if (url.pathname === "/v1/capabilities") return Response.json({ schema_version: 1, generation: 2, models: ["new-model"], protocols: [], plugins: [{ key: "new-plugin", models: ["new-model"], routes: [] }] });
    if (url.pathname === "/v1/tasks/new-plugin" && request.method === "POST") { submissions++; return Response.json({ task_id: "job-1", status: "SUBMITTED" }); }
    if (url.pathname === "/v1/tasks/job-1") return Response.json({ task_id: "job-1", status: "SUCCESS" });
    if (url.pathname === "/v1/tasks/queued") return Response.json({ status: ++queuedReads === 1 ? "QUEUED" : "SUCCESS" });
    if (url.pathname === "/v1/tasks/failed") return Response.json({ status: "FAILURE", fail_reason: "Provider rejected the task" });
    if (["/v1/responses/response-1", "/v1/videos/video-1", "/v1/audio/transcriptions/tasks/audio-1"].includes(url.pathname)) return Response.json({ status: "completed" });
    if (url.pathname === "/custom/job") return Response.json({ status: "vendor_done" });
    if (url.pathname === "/v1/tasks/job-1/artifacts") return Response.json({ task_id: "job-1", artifacts: [{ key: "image", type: "image", content_url: "/v1/tasks/job-1/artifacts/image/content" }] });
    if (url.pathname.endsWith("/artifacts/image/content")) return new Response("pixels", { headers: { "content-type": "image/png" } });
    if (url.pathname === "/v1/images/edits") { const form = await request.formData(); return Response.json({ model: form.get("model"), file: await (form.get("image") as Blob).text() }); }
    if (url.pathname === "/v1/chat/completions") return new Response("data: {\"answer\":\"hello\"}\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    if (url.pathname === "/v1/fail") { submissions++; return Response.json({ error: { code: "busy", message: "Try later" } }, { status: 429, headers: { "retry-after": "5", "x-request-id": "req-1" } }); }
    if (url.pathname === "/v1/redirect") return Response.redirect("https://example.com/private", 302);
    if (url.pathname === "/v1/null-error") return Response.json(null, { status: 502 });
    if (url.pathname === "/v1/unchanged") return new Response(null, { status: 304, headers: { etag: "version-1" } });
    if (url.pathname === "/v1/headers") return Response.json(Object.fromEntries(request.headers));
    return Response.json({ error: "not_found" }, { status: 404 });
  } });
  issuer = gateway.url.origin;
});
afterAll(() => gateway.stop(true));
test("release tarballs install with Node ESM, CommonJS and standalone TypeScript declarations", async () => {
  const root = resolve(import.meta.dir, ".."), directory = await mkdtemp(join(tmpdir(), "new-api-sdk-"));
  try {
    const manifest = await Bun.file(join(root, "assets/manifest.json")).json();
    const dependencies: Record<string, string> = {};
    for (const kind of ["server", "client"]) {
      const artifact = join(root, "assets", manifest.files[kind].path.slice("/sdk/".length));
      const bytes = await Bun.file(artifact).arrayBuffer();
      expect(new Bun.CryptoHasher("sha256").update(bytes).digest("hex")).toBe(manifest.files[kind].sha256);
      dependencies[`@new-api/${kind}-sdk`] = artifact.replaceAll("\\", "/");
    }
    await Bun.write(join(directory, "package.json"), JSON.stringify({ type: "module", dependencies }));
    const install = Bun.spawnSync(["bun", "install", "--ignore-scripts"], { cwd: directory });
    expect(install.exitCode, install.stderr.toString()).toBe(0);
    await Bun.write(join(directory, "check.mjs"), `import {createServerClient, createBFF} from '@new-api/server-sdk'; import {createBrowserClient} from '@new-api/client-sdk'; if (![createServerClient,createBFF,createBrowserClient].every(f=>typeof f==='function')) throw Error('Missing exports');`);
    await Bun.write(join(directory, "check.cjs"), `const {createServerClient,createBFF}=require('@new-api/server-sdk'); if (typeof createBFF !== 'function' || !createServerClient({baseUrl:'https://example.com',accessToken:'test'})) throw Error('Invalid CommonJS');`);
    for (const file of ["check.mjs", "check.cjs"]) { const run = Bun.spawnSync(["node", file], { cwd: directory }); expect(run.exitCode, run.stderr.toString()).toBe(0); }
    await Bun.write(join(directory, "check.ts"), `import {createServerClient,OAuthClient} from '@new-api/server-sdk'; import type {BFFConfig} from '@new-api/server-sdk'; import {createBrowserClient} from '@new-api/client-sdk'; const headers: BFFConfig['forwardHeaders']=['X-Plugin-Mode']; void headers; const api=createServerClient({baseUrl:'https://example.com',accessToken:'test'}); void api.wait({kind:'response',id:'job'}); void createBrowserClient({mode:'bff',bffUrl:'/newapi'}); const oauth=new OAuthClient({baseUrl:'https://example.com',clientId:'app',redirectUri:'https://app.example/callback'}); void oauth.verifyIDToken('token');`);
    await Bun.write(join(directory, "check.cts"), `import {createServerClient} from '@new-api/server-sdk'; void createServerClient({baseUrl:'https://example.com',accessToken:'test'}).models();`);
    await Bun.write(join(directory, "tsconfig.json"), JSON.stringify({ compilerOptions: { noEmit: true, strict: true, target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", lib: ["ES2022", "DOM", "DOM.Iterable"], types: [] }, files: ["check.ts", "check.cts"] }));
    const compile = Bun.spawnSync(["bun", join(root, "node_modules/typescript/bin/tsc"), "--project", join(directory, "tsconfig.json")], { cwd: directory });
    expect(compile.exitCode, compile.stdout.toString() + compile.stderr.toString()).toBe(0);
  } finally { await rm(directory, { recursive: true, force: true }); }
}, 30_000);
function oauth(redirectUri = "http://localhost:3000/callback") { return new OAuthClient({ baseUrl: issuer, clientId: "client", redirectUri }); }
function callback(authorizationURL: string) {
  const url = new URL(authorizationURL), code = crypto.randomUUID();
  codes.set(code, { nonce: url.searchParams.get("nonce")!, challenge: url.searchParams.get("code_challenge")!, redirect: url.searchParams.get("redirect_uri")! });
  const result = new URL(url.searchParams.get("redirect_uri")!);
  for (const [key, value] of Object.entries({ code, state: url.searchParams.get("state")!, iss: issuer })) result.searchParams.set(key, value);
  return result.href;
}
function memoryStore() {
  const records = new Map<string, BFFSession | AuthorizationTransaction>();
  const locks = new Map<string, Promise<unknown>>();
  const store: SessionStore = {
    async get(key) { return structuredClone(records.get(key)); },
    async set(key, value) { records.set(key, structuredClone(value)); },
    async delete(key) { records.delete(key); },
    async withLock(key, work) { const next = (locks.get(key) ?? Promise.resolve()).catch(() => {}).then(work); locks.set(key, next); try { return await next; } finally { if (locks.get(key) === next) locks.delete(key); } },
  };
  return { records, store };
}
describe("OAuth trust boundaries", () => {
  test("PKCE login, userinfo, refresh and revoke", async () => {
    const client = oauth(), flow = await client.begin();
    expect(new URL(flow.url).searchParams.get("code_challenge_method")).toBe("S256");
    const result = await client.complete(callback(flow.url), flow.transaction);
    expect(result.user.sub).toBe("user-1"); expect(result.tokens.access_token).toBe("initial");
    expect((await client.refresh(result.tokens.refresh_token!)).refresh_token).toBe("rotated");
    await client.revoke("rotated");
  });
  test("state, expiry, issuer, denial and malformed transactions fail before exchange", async () => {
    const client = oauth(), flow = await client.begin(), valid = callback(flow.url), before = exchanges;
    for (const url of [valid.replace(/state=[^&]+/, "state=foreign"), valid.replace(/iss=[^&]+/, "iss=https%3A%2F%2Fevil.example"), valid + "&code=duplicate", valid + "&error=access_denied"]) await expect(client.complete(url, flow.transaction)).rejects.toBeInstanceOf(NewAPIError);
    for (const patch of [{ expiresAt: 0 }, { expiresAt: NaN }, { verifier: "" }, { nonce: "" }, { clientId: "other" }]) await expect(client.complete(valid, { ...flow.transaction, ...patch })).rejects.toBeInstanceOf(NewAPIError);
    expect(exchanges).toBe(before);
  });
  test("registered callback query parameters are preserved and checked", async () => {
    const client = oauth("http://localhost:3000/callback?application=demo"), flow = await client.begin();
    const valid = callback(flow.url);
    await expect(client.complete(valid.replace("application=demo", "application=other"), flow.transaction)).rejects.toMatchObject({ code: "invalid_transaction" });
    expect((await client.complete(valid, flow.transaction)).user.sub).toBe("user-1");
  });
  test("wrong nonce, audience, issuer, future iat, expiry and signature fail", async () => {
    const client = oauth(), flow = await client.begin();
    tokenNonceOverride = "other";
    try { await expect(client.complete(callback(flow.url), flow.transaction)).rejects.toMatchObject({ code: "invalid_id_token" }); } finally { tokenNonceOverride = undefined; }
    for (const claims of [{ aud: "other" }, { iss: "https://other.example" }, { iat: Math.floor(Date.now() / 1000) + 600 }, { exp: 1 }, { nonce: "other" }]) {
      const jwt = await new SignJWT({ iss: issuer, aud: "client", sub: "user-1", iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300, nonce: "expected", ...claims }).setProtectedHeader({ alg: "RS256", kid: "test-key" }).sign(signingKey.privateKey);
      await expect(client.verifyIDToken(jwt, "expected")).rejects.toMatchObject({ code: "invalid_id_token" });
    }
    const foreign = await generateKeyPair("RS256");
    const forged = await new SignJWT({}).setProtectedHeader({ alg: "RS256", kid: "test-key" }).setIssuer(issuer).setAudience("client").setSubject("user-1").setIssuedAt().setExpirationTime("5m").sign(foreign.privateKey);
    await expect(client.verifyIDToken(forged)).rejects.toMatchObject({ code: "invalid_id_token" });
  });
});
describe("BFF integration", () => {
  test("browser-bound login, CSRF, proxy, refresh serialization, logout and replay", async () => {
    const { records, store } = memoryStore(), appOrigin = "http://localhost:3000";
    const bff = createBFF({ baseUrl: issuer, clientId: "client", clientSecret: "secret", appOrigin, redirectUri: appOrigin + "/newapi/callback", store, forwardHeaders: ["X-Plugin-Mode"] });
    const login = await bff.handle(new Request(appOrigin + "/newapi/login", { method: "POST", headers: { Origin: appOrigin } }));
    const binding = login.headers.getSetCookie()[0].split(";")[0], redirect = callback((await login.json()).url);
    expect((await bff.handle(new Request(redirect))).status).toBe(400);
    const result = await bff.handle(new Request(redirect, { headers: { Cookie: binding } }));
    expect(result.status).toBe(303);
    const sessionCookie = result.headers.getSetCookie()[0].split(";")[0];
    expect(result.headers.getSetCookie()[0]).toContain("HttpOnly");
    expect((await bff.handle(new Request(redirect, { headers: { Cookie: binding } }))).status).toBe(400);
    const sessionResponse = await bff.handle(new Request(appOrigin + "/newapi/session", { headers: { Cookie: sessionCookie } }));
    const session = await sessionResponse.json(); expect(session.user.sub).toBe("user-1"); expect(session.tokens).toBeUndefined();
    const rejectedHeaders: Record<string, string>[] = [{ Cookie: sessionCookie, Origin: "https://evil.example", "x-newapi-csrf": session.csrfToken }, { Cookie: sessionCookie, Origin: appOrigin }];
    for (const headers of rejectedHeaders) expect((await bff.handle(new Request(appOrigin + "/newapi/logout", { method: "POST", headers }))).status).toBe(403);
    expect((await bff.handle(new Request(appOrigin + "/newapi/proxy/v1/headers", { headers: { Cookie: sessionCookie } }))).status).toBe(403);
    const forwarded = await bff.handle(new Request(appOrigin + "/newapi/proxy/v1/headers", { headers: { Cookie: sessionCookie, "x-newapi-csrf": session.csrfToken, Authorization: "Bearer stolen", "x-api-key": "stolen", "anthropic-beta": "computer-use-2025-01-24", "anthropic-version": "2023-06-01", "x-dashscope-sse": "enable", "x-plugin-mode": "extended", "x-ignored-header": "ignored", "x-forwarded-for": "untrusted" } }));
    const upstreamHeaders = await forwarded.json(); expect(upstreamHeaders.authorization).toBe("Bearer initial"); expect(upstreamHeaders.cookie).toBeUndefined(); expect(upstreamHeaders["x-api-key"]).toBeUndefined();
    expect(upstreamHeaders["anthropic-beta"]).toBe("computer-use-2025-01-24"); expect(upstreamHeaders["anthropic-version"]).toBe("2023-06-01"); expect(upstreamHeaders["x-dashscope-sse"]).toBe("enable"); expect(upstreamHeaders["x-plugin-mode"]).toBe("extended");
    expect(upstreamHeaders["x-ignored-header"]).toBeUndefined(); expect(upstreamHeaders["x-forwarded-for"]).toBeUndefined(); expect(upstreamHeaders["x-newapi-csrf"]).toBeUndefined();
    expect((await bff.handle(new Request(appOrigin + "/newapi/proxy/v1/unchanged", { headers: { Cookie: sessionCookie, "x-newapi-csrf": session.csrfToken, "if-none-match": "version-1" } }))).status).toBe(304);
    for (const path of ["/api/user/self", "/oauth/token", "/oauth/introspect", "/private/endpoint"]) expect((await bff.handle(new Request(appOrigin + "/newapi/proxy" + path, { headers: { Cookie: sessionCookie, "x-newapi-csrf": session.csrfToken } }))).status).toBe(403);
    const entry = [...records].find(([key]) => key.startsWith("session:"))!;
    (entry[1] as BFFSession).tokens.expiresAt = 1;
    const before = rotations;
    const reads = await Promise.all(Array.from({ length: 3 }, () => bff.handle(new Request(appOrigin + "/newapi/session", { headers: { Cookie: sessionCookie } }))));
    expect(reads.map(response => response.status)).toEqual([200, 200, 200]); expect(rotations - before).toBe(1);
    const logout = await bff.handle(new Request(appOrigin + "/newapi/logout", { method: "POST", headers: { Cookie: sessionCookie, Origin: appOrigin, "x-newapi-csrf": session.csrfToken } }));
    expect(logout.status).toBe(204); expect(logout.headers.getSetCookie()[0]).toContain("Max-Age=0");
    expect((await bff.handle(new Request(appOrigin + "/newapi/session", { headers: { Cookie: sessionCookie } }))).status).toBe(401);
  });
  test("BFF rejects credential, routing and connection headers in the forwarding configuration", () => {
    const { store } = memoryStore(), appOrigin = "http://localhost:3000";
    for (const header of ["AUTHORIZATION", "Cookie", "Set-Cookie", "Proxy-Authorization", "X-Api-Key", "X-Goog-Api-Key", "Mj-Api-Secret", "Host", "Origin", "Referer", "Forwarded", "X-Forwarded-For", "X-Real-IP", "X-Original-URL", "X-Rewrite-URL", "Sec-Fetch-Site", "X-Newapi-Csrf", "Connection", "Content-Length", "Transfer-Encoding", "Upgrade", "*", "X-Invalid\r\nHeader"]) {
      expect(() => createBFF({ baseUrl: issuer, clientId: "client", clientSecret: "secret", appOrigin, redirectUri: appOrigin + "/newapi/callback", store, forwardHeaders: [header] })).toThrow(NewAPIError);
    }
  });
  test("logout and concurrent refresh cannot recreate a deleted session", async () => {
    const { records, store } = memoryStore(), appOrigin = "http://localhost:3000", id = "a".repeat(43);
    records.set("session:" + id, { tokens: { access_token: "old", refresh_token: "old", token_type: "Bearer", scope: "openid", expires_in: 1, expiresAt: 1 }, user: { sub: "u" }, csrfToken: "csrf", expiresAt: Date.now() + 600_000 });
    const bff = createBFF({ baseUrl: issuer, clientId: "client", clientSecret: "secret", appOrigin, redirectUri: appOrigin + "/newapi/callback", store });
    const headers = { Cookie: "newapi%2Fnewapi-session=" + id, Origin: appOrigin, "x-newapi-csrf": "csrf" };
    await Promise.all([bff.handle(new Request(appOrigin + "/newapi/session", { headers })), bff.handle(new Request(appOrigin + "/newapi/logout", { method: "POST", headers }))]);
    expect(records.has("session:" + id)).toBe(false);
  });
  test("a failed rotation removes the BFF session without submitting work", async () => {
    const { records, store } = memoryStore(), appOrigin = "http://localhost:3000", id = "b".repeat(43);
    records.set("session:" + id, { tokens: { access_token: "old", refresh_token: "old", token_type: "Bearer", scope: "openid", expires_in: 1, expiresAt: 1 }, user: { sub: "u" }, csrfToken: "csrf", expiresAt: Date.now() + 600_000 });
    const bff = createBFF({ baseUrl: issuer, clientId: "client", clientSecret: "secret", appOrigin, redirectUri: appOrigin + "/newapi/callback", store });
    const before = submissions; rejectRefresh = true;
    try {
      const result = await bff.handle(new Request(appOrigin + "/newapi/proxy/v1/tasks/new-plugin", { method: "POST", headers: { Cookie: "newapi%2Fnewapi-session=" + id, Origin: appOrigin, "x-newapi-csrf": "csrf" }, body: "{}" }));
      expect(result.status).toBe(401); expect(records.has("session:" + id)).toBe(false); expect(submissions).toBe(before);
    } finally { rejectRefresh = false; }
  });
});
describe("generation protocols and transport", () => {
  test("new plugins work with the existing SDK and task artifacts", async () => {
    const api = createServerClient({ baseUrl: issuer, accessToken: "api-token" });
    const capabilities = await api.capabilities(); expect(capabilities.plugins[0].key).toBe("new-plugin");
    const before = submissions, submitted = await api.submitTask("new-plugin", { model: "new-model" });
    expect((await api.wait({ kind: "task", id: String(submitted.task_id) }, { intervalMs: 100 })).status).toBe("SUCCESS");
    expect(submissions - before).toBe(1);
    const artifacts = await api.artifacts("job-1"); expect(artifacts.artifacts[0].key).toBe("image");
    expect(await (await api.artifact("job-1", "image")).text()).toBe("pixels");
    const form = new FormData(); form.set("model", "image-model"); form.set("image", new Blob(["input"]), "input.png");
    expect(await api.editImage(form)).toEqual({ model: "image-model", file: "input" });
    const stream = []; for await (const event of api.chatStream({ model: "m", messages: [] })) stream.push(event.data);
    expect(stream).toEqual(['{"answer":"hello"}', "[DONE]"]);
  });
  test("no automatic submit replay; errors preserve request ID and Retry-After", async () => {
    const api = createServerClient({ baseUrl: issuer, accessToken: "token" }), before = submissions;
    await expect(api.json("/v1/fail", { method: "POST", body: {} })).rejects.toMatchObject({ code: "busy", status: 429, requestId: "req-1", retryAfter: "5" });
    expect(submissions - before).toBe(1);
    await expect(api.json("/v1/redirect")).rejects.toMatchObject({ code: "redirect_rejected" });
    await expect(api.json("/v1/null-error")).rejects.toMatchObject({ code: "http_error", status: 502 });
    expect((await api.request("/v1/unchanged", { headers: { "if-none-match": "version-1" } })).status).toBe(304);
    const abort = new AbortController(); abort.abort(); await expect(api.models({ signal: abort.signal })).rejects.toMatchObject({ code: "aborted" });
    for (const path of ["//evil.example/", "/%2e%2e/api", "/v1\\evil", "/../escape"]) expect(() => gatewayURL(issuer + "/gateway", path)).toThrow();
    expect(gatewayURL(issuer, "/v1/custom?source=https%3A%2F%2Fexample.com%2Ffile").searchParams.get("source")).toBe("https://example.com/file");
    expect(() => openWebSocket({ baseUrl: issuer, accessToken: "secret" }, "/wrong/v1/realtime", () => {})).toThrow();
    expect(await openWebSocket({ baseUrl: issuer, accessToken: "secret" }, "/v1/realtime?model=m", (url, headers) => ({ url, headers }))).toMatchObject({ headers: { Authorization: "Bearer secret" } });
  });
  test("polling supports every retained task protocol and reports terminal failures", async () => {
    const api = createServerClient({ baseUrl: issuer, accessToken: "token" });
    for (const reference of [{ kind: "response", id: "response-1" }, { kind: "video", id: "video-1" }, { kind: "transcription", id: "audio-1" }] as const) expect((await api.wait(reference)).status).toBe("completed");
    queuedReads = 0; const progress: unknown[] = [];
    expect((await api.wait({ kind: "task", id: "queued" }, { intervalMs: 100, onProgress: task => progress.push(task.status) })).status).toBe("SUCCESS");
    expect(progress).toEqual(["QUEUED", "SUCCESS"]);
    await expect(api.wait({ kind: "task", id: "failed" })).rejects.toMatchObject({ code: "task_failed", message: "Provider rejected the task" });
    await expect(api.wait({ kind: "native", id: "job", path: "/custom/job" })).rejects.toMatchObject({ code: "unknown_task_status" });
    await expect(api.wait({ kind: "task", id: "queued" }, { intervalMs: 0 })).rejects.toMatchObject({ code: "invalid_poll_options" });
    const stop = new AbortController(); stop.abort(); await expect(api.wait({ kind: "task", id: "queued" }, { signal: stop.signal })).rejects.toBeDefined();
  });
  test("SSE handles split UTF8, multiline, CRLF and final CR; incomplete events reject", async () => {
    const bytes = new TextEncoder().encode(": comment\r\nid: 1\r\nevent: delta\r\ndata: 你\r\ndata: 好\r\n\r\ndata: done\r\r");
    const response = new Response(new ReadableStream({ start(controller) { for (const byte of bytes) controller.enqueue(new Uint8Array([byte])); controller.close(); } }), { headers: { "content-type": "text/event-stream" } });
    const events = []; for await (const event of readSSE(response)) events.push(event);
    expect(events).toEqual([{ event: "delta", id: "1", data: "你\n好" }, { event: "message", id: "1", data: "done" }]);
    const incomplete = readSSE(new Response("data: incomplete\n", { headers: { "content-type": "text/event-stream" } }));
    await expect(incomplete.next()).rejects.toMatchObject({ code: "stream_interrupted" });
  });
});
describe("public browser lifecycle", () => {
  test("login, AI, refresh, callback replay and logout; no persistent credentials", async () => {
    const data = new Map<string, string>();
    Object.assign(globalThis, { location: { origin: "http://localhost:3000", href: "http://localhost:3000/callback" }, history: { state: null, replaceState() {} }, sessionStorage: { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => data.set(key, value), removeItem: (key: string) => data.delete(key) } });
    const client = createBrowserClient({ mode: "public", baseUrl: issuer, clientId: "client", redirectUri: "http://localhost:3000/callback" });
    const loginURL = await client.login(), redirected = callback(loginURL);
    expect([...data.values()].join()).not.toContain("access_token");
    initialExpiresIn = 1;
    try { expect((await client.handleCallback(redirected)).sub).toBe("user-1"); } finally { initialExpiresIn = 3600; }
    expect(data.size).toBe(0);
    const before = rotations;
    expect((await Promise.all([client.api.userinfo(), client.api.userinfo(), client.api.userinfo()])).map(user => user.sub)).toEqual(["user-1", "user-1", "user-1"]); expect(rotations - before).toBe(1);
    await expect(client.handleCallback(redirected)).rejects.toMatchObject({ code: "invalid_transaction" });
    await client.logout(); expect(client.state).toBe("anonymous"); expect(client.user).toBeUndefined();
    await expect(client.api.models()).rejects.toMatchObject({ code: "unauthenticated" });
    client.dispose();
  });
  test("a late session restore cannot restore an account after dispose", async () => {
    let release!: (response: Response) => void;
    const deferredFetch = Object.assign(() => new Promise<Response>(resolve => { release = resolve; }), { preconnect: fetch.preconnect });
    const client = createBrowserClient({ mode: "bff", bffUrl: "/newapi", fetch: deferredFetch });
    const restoring = client.restoreSession(); client.dispose();
    release(Response.json({ user: { sub: "old" }, csrfToken: "csrf" }));
    await expect(restoring).rejects.toMatchObject({ code: "session_changed" });
    expect(client.state).toBe("anonymous"); expect(client.user).toBeUndefined();
  });
  test.each(["success", "refresh_failed", "revoke_failed", "logout_on_refresh_state"])("public logout waits for rotation, revokes the latest token and reports failures: %s", async outcome => {
    const active = new Set(["refresh"]), revoked: string[] = [];
    let startRefresh!: () => void, finishRefresh!: () => void, businessRequests = 0;
    const started = new Promise<void>(resolve => { startRefresh = resolve; });
    const released = new Promise<void>(resolve => { finishRefresh = resolve; });
    const gatedFetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname, body = new URLSearchParams(String(init?.body));
      if (path === "/oauth/token" && body.get("grant_type") === "refresh_token") {
        const response = outcome === "refresh_failed" ? Response.json({ error: "invalid_grant" }, { status: 400 }) : await fetch(input, init);
        if (response.ok) { active.delete("refresh"); active.add((await response.clone().json()).refresh_token); }
        startRefresh(); await released; return response;
      }
      if (path === "/oauth/revoke") {
        const token = body.get("token")!; revoked.push(token);
        if (outcome === "revoke_failed") return Response.json({ error: "revocation_failed" }, { status: 502 });
        active.delete(token); return new Response(null);
      }
      if (path.startsWith("/v1/")) businessRequests++;
      return fetch(input, init);
    }, { preconnect: fetch.preconnect });
    const client = createBrowserClient({ mode: "public", baseUrl: issuer, clientId: "client", redirectUri: "http://localhost:3000/callback", fetch: gatedFetch });
    initialExpiresIn = 1;
    try { await client.handleCallback(callback(await client.login())); } finally { initialExpiresIn = 3600; }
    let loggingOut: Promise<unknown> | undefined;
    if (outcome === "logout_on_refresh_state") client.subscribe(state => {
      if (state === "refreshing") loggingOut = client.logout().then(() => undefined, error => error);
    });
    const reading = client.api.models().catch(error => error);
    await started;
    loggingOut ??= client.logout().then(() => undefined, error => error);
    expect(client.state).toBe("anonymous"); expect(client.user).toBeUndefined();
    finishRefresh();
    const logoutError = await loggingOut;
    if (outcome === "refresh_failed" || outcome === "revoke_failed") expect(logoutError).toMatchObject({ code: outcome === "refresh_failed" ? "invalid_grant" : "revocation_failed" });
    else expect(logoutError).toBeUndefined();
    expect(await reading).toMatchObject({ code: outcome === "refresh_failed" ? "invalid_grant" : "session_changed" });
    expect(revoked).toEqual([outcome === "refresh_failed" ? "refresh" : "rotated"]);
    expect([...active]).toEqual(outcome === "revoke_failed" ? ["rotated"] : []);
    expect(businessRequests).toBe(0); expect(client.state).toBe("anonymous"); expect(client.user).toBeUndefined();
    client.dispose();
  });
  test("browser BFF login accepts authorization query parameters and ends its cookie session", async () => {
    const { store } = memoryStore(), appOrigin = "http://localhost:3000";
    const bff = createBFF({ baseUrl: issuer, clientId: "client", clientSecret: "secret", appOrigin, redirectUri: appOrigin + "/newapi/callback", store });
    const cookies = new Map<string, string>();
    const cookieFetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set("Cookie", [...cookies].map(([key, value]) => `${key}=${value}`).join("; "));
      if (init?.method === "POST") headers.set("Origin", appOrigin);
      const response = await bff.handle(new Request(String(input), { ...init, headers }));
      for (const cookie of response.headers.getSetCookie()) { const [name, value] = cookie.split(";")[0].split("="); if (value) cookies.set(name, value); else cookies.delete(name); }
      return response;
    }, { preconnect: fetch.preconnect });
    const client = createBrowserClient({ mode: "bff", bffUrl: "/newapi", fetch: cookieFetch });
    const url = await client.login(); expect(new URL(url).searchParams.has("code_challenge")).toBe(true);
    expect((await cookieFetch(callback(url))).status).toBe(303);
    expect((await client.restoreSession())?.sub).toBe("user-1");
    expect((await client.api.userinfo()).sub).toBe("user-1");
    await client.logout(); expect(client.state).toBe("anonymous"); expect(cookies.size).toBe(0);
    await expect(client.restoreSession()).rejects.toMatchObject({ status: 401 });
  });
});
