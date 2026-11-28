import { createTransport, GatewayAPI } from "../../shared/api.js";
import { OAuthClient, randomValue } from "../../shared/oauth.js";
import type { AuthorizationTransaction, OAuthConfig } from "../../shared/oauth.js";
import { assertSecureURL, gatewayURL, NewAPIError } from "../../shared/types.js";
import type { TokenSession, UserInfo } from "../../shared/types.js";

export interface BFFSession { tokens: TokenSession; user: UserInfo; csrfToken: string; expiresAt: number }
export interface SessionStore {
  get(key: string): Promise<BFFSession | AuthorizationTransaction | undefined>;
  set(key: string, value: BFFSession | AuthorizationTransaction, ttlSeconds: number): Promise<void>;
  delete(key: string): Promise<void>;
  /** Must serialize work for this key across every BFF instance using the store. */
  withLock<T>(key: string, work: () => Promise<T>): Promise<T>;
}
export interface BFFConfig extends OAuthConfig {
  clientSecret: string;
  appOrigin: string;
  store: SessionStore;
  prefix?: string;
  scope?: string;
  /** Additional gateway-relative plugin prefixes, e.g. /kling/. Never /api/. */
  nativePrefixes?: string[];
  /** Additional non-credential protocol headers accepted from the browser. */
  forwardHeaders?: string[];
}

function cookieValue(request: Request, name: string): string | undefined {
  const entry = request.headers.get("cookie")?.split(";").map(part => part.trim()).find(part => part.startsWith(name + "="));
  const value = entry?.slice(name.length + 1);
  return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : undefined;
}
function sessionRecord(value: BFFSession | AuthorizationTransaction | undefined): value is BFFSession { return !!value && "tokens" in value; }

export function createBFF(config: BFFConfig) {
  assertSecureURL(config.appOrigin);
  const origin = new URL(config.appOrigin).origin;
  if (origin !== config.appOrigin || new URL(config.redirectUri).origin !== origin || !config.clientSecret) throw new NewAPIError("invalid_configuration", "BFF origin and callback must share an origin and clientSecret is required");
  const oauth = new OAuthClient(config);
  const prefix = config.prefix ?? "/newapi";
  if (!/^\/[A-Za-z0-9/_-]+$/.test(prefix) || prefix.endsWith("/")) throw new NewAPIError("invalid_configuration", "BFF prefix must be an absolute path without a trailing slash");
  const secure = new URL(origin).protocol === "https:";
  const cookieNamespace = encodeURIComponent(prefix);
  const sessionCookie = `${secure ? "__Host-" : ""}newapi${cookieNamespace}-session`;
  const transactionCookie = `${secure ? "__Host-" : ""}newapi${cookieNamespace}-login`;
  const ttl = 8 * 60 * 60;
  const nativePrefixes = config.nativePrefixes ?? [];
  for (const path of nativePrefixes) {
    if (!/^\/[A-Za-z0-9_-]+\/$/.test(path) || ["/api/", "/oauth/", "/sdk/"].includes(path)) throw new NewAPIError("invalid_configuration", "Native prefixes must name a single plugin namespace");
  }
  const forwardHeaders = ["content-type", "accept", "range", "if-range", "if-none-match", "if-modified-since", "anthropic-version", "anthropic-beta", "x-dashscope-sse"];
  for (const header of config.forwardHeaders ?? []) {
    const name = header.toLowerCase();
    if (!/^[!#$%&'*+.^`|~0-9a-z-]+$/.test(name) || name === "*" || /^(proxy-|sec-|x-forwarded-|x-newapi-)/.test(name) || ["authorization", "cookie", "cookie2", "set-cookie", "x-api-key", "x-goog-api-key", "mj-api-secret", "host", "content-length", "connection", "keep-alive", "te", "trailer", "transfer-encoding", "upgrade", "expect", "origin", "referer", "forwarded", "via", "x-real-ip", "x-original-url", "x-rewrite-url"].includes(name)) {
      throw new NewAPIError("invalid_configuration", "Only non-credential protocol headers may be forwarded");
    }
    forwardHeaders.push(name);
  }
  function cookie(name: string, value: string, seconds: number) {
    return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${secure ? "; Secure" : ""}`;
  }
  function checkOrigin(request: Request) {
    if (request.headers.get("origin") !== origin || request.headers.get("sec-fetch-site") === "cross-site") throw new NewAPIError("csrf_rejected", "Same-origin request required", 403);
  }
  function allowed(path: string) {
    const url = gatewayURL(config.baseUrl, path);
    const pathname = url.pathname.slice(new URL(config.baseUrl).pathname.replace(/\/$/, "").length);
    return pathname.startsWith("/v1/") || pathname.startsWith("/v1beta/") || pathname.startsWith("/mj/") || /^\/oauth\/orders\/(topup|subscription|product)\/[^/]+$/.test(pathname) || nativePrefixes.some(item => pathname.startsWith(item)) || ["/oauth/userinfo", "/oauth/pricing", "/oauth/subscription/plans", "/oauth/subscription/checkout", "/oauth/products", "/oauth/products/checkout", "/oauth/topup/checkout", "/oauth/payment/methods", "/oauth/logs"].includes(pathname);
  }
  async function current(request: Request): Promise<{ id: string; session: BFFSession }> {
    const id = cookieValue(request, sessionCookie);
    if (!id) throw new NewAPIError("unauthenticated", "Sign in to continue", 401);
    const value = await config.store.get("session:" + id);
    if (!sessionRecord(value) || value.expiresAt <= Date.now()) throw new NewAPIError("unauthenticated", "Session expired", 401);
    return { id, session: value };
  }
  async function accessToken(request: Request): Promise<string> {
    const { id } = await current(request);
    return config.store.withLock("session:" + id, async () => {
      const value = await config.store.get("session:" + id);
      if (!sessionRecord(value) || value.expiresAt <= Date.now()) throw new NewAPIError("unauthenticated", "Session expired", 401);
      if (value.tokens.expiresAt - Date.now() > 60_000) return value.tokens.access_token;
      if (!value.tokens.refresh_token) throw new NewAPIError("unauthenticated", "Sign in again", 401);
      try {
        const tokens = await oauth.refresh(value.tokens.refresh_token);
        value.tokens = { ...tokens, id_token: value.tokens.id_token };
        await config.store.set("session:" + id, value, Math.max(1, Math.ceil((value.expiresAt - Date.now()) / 1000)));
        return tokens.access_token;
      } catch (error) {
        // An ambiguous rotation response cannot safely be retried with the old refresh token.
        await config.store.delete("session:" + id);
        throw new NewAPIError("unauthenticated", "Session refresh failed; sign in again", 401);
      }
    });
  }
  async function handle(request: Request): Promise<Response> {
    try {
      const url = new URL(request.url);
      if (url.origin !== origin) throw new NewAPIError("invalid_origin", "Unexpected BFF origin", 400);
      if (url.pathname === prefix + "/login" && request.method === "POST") {
        checkOrigin(request);
        const { url: loginURL, transaction } = await oauth.begin(config.scope);
        const binding = randomValue();
        await config.store.set("login:" + binding, transaction, 300);
        return Response.json({ url: loginURL }, { headers: { "Set-Cookie": cookie(transactionCookie, binding, 300), "Cache-Control": "no-store" } });
      }
      if (url.pathname === new URL(config.redirectUri).pathname && request.method === "GET") {
        const binding = cookieValue(request, transactionCookie);
        if (!binding) throw new NewAPIError("invalid_transaction", "Missing login binding", 400);
        const transaction = await config.store.withLock("login:" + binding, async () => {
          const value = await config.store.get("login:" + binding);
          await config.store.delete("login:" + binding);
          return value;
        });
        if (!transaction || sessionRecord(transaction)) throw new NewAPIError("invalid_transaction", "Login transaction expired or was already used", 400);
        const { tokens, user } = await oauth.complete(request.url, transaction);
        const oldId = cookieValue(request, sessionCookie);
        if (oldId) await config.store.withLock("session:" + oldId, async () => {
          const old = await config.store.get("session:" + oldId);
          await config.store.delete("session:" + oldId);
          if (sessionRecord(old) && old.tokens.refresh_token) await oauth.revoke(old.tokens.refresh_token);
        });
        const id = randomValue();
        await config.store.set("session:" + id, { tokens, user, csrfToken: randomValue(), expiresAt: Date.now() + ttl * 1000 }, ttl);
        const headers = new Headers({ Location: origin, "Cache-Control": "no-store" });
        headers.append("Set-Cookie", cookie(sessionCookie, id, ttl));
        headers.append("Set-Cookie", cookie(transactionCookie, "", 0));
        return new Response(null, { status: 303, headers });
      }
      if (url.pathname === prefix + "/session" && request.method === "GET") {
        await accessToken(request);
        const { session } = await current(request);
        return Response.json({ user: session.user, csrfToken: session.csrfToken, expiresAt: session.expiresAt }, { headers: { "Cache-Control": "no-store" } });
      }
      const { id, session } = await current(request);
      if (!["GET", "HEAD"].includes(request.method)) {
        checkOrigin(request);
        if (request.headers.get("x-newapi-csrf") !== session.csrfToken) throw new NewAPIError("csrf_rejected", "Invalid CSRF token", 403);
      }
      if (url.pathname === prefix + "/logout" && request.method === "POST") {
        let revocationFailed = false;
        await config.store.withLock("session:" + id, async () => {
          const value = await config.store.get("session:" + id);
          await config.store.delete("session:" + id);
          if (sessionRecord(value) && value.tokens.refresh_token) {
            try { await oauth.revoke(value.tokens.refresh_token); } catch { revocationFailed = true; }
          }
        });
        if (revocationFailed) return Response.json({ error: { code: "revocation_failed", message: "Local session ended, but gateway revocation could not be confirmed" } }, { status: 502, headers: { "Set-Cookie": cookie(sessionCookie, "", 0), "Cache-Control": "no-store" } });
        return new Response(null, { status: 204, headers: { "Set-Cookie": cookie(sessionCookie, "", 0), "Cache-Control": "no-store" } });
      }
      if (!url.pathname.startsWith(prefix + "/proxy/")) throw new NewAPIError("not_found", "BFF endpoint not found", 404);
      // Native plugins may submit work with GET, so every proxy request needs proof.
      if (request.headers.get("x-newapi-csrf") !== session.csrfToken) throw new NewAPIError("csrf_rejected", "Invalid CSRF token", 403);
      const path = url.pathname.slice((prefix + "/proxy").length) + url.search;
      if (!allowed(path)) throw new NewAPIError("forbidden_path", "This gateway path is not exposed by the BFF", 403);
      const token = await accessToken(request);
      const target = gatewayURL(config.baseUrl, path);
      const headers = new Headers();
      for (const name of forwardHeaders) {
        const value = request.headers.get(name); if (value) headers.set(name, value);
      }
      headers.set("Authorization", `Bearer ${token}`);
      const upstream = await (config.fetch ?? fetch)(target, {
        method: request.method, headers, body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body,
        // Node fetch requires duplex for request streams; browsers never execute this module.
        ...{ duplex: "half" as const }, redirect: "manual", credentials: "omit", signal: AbortSignal.any([request.signal, AbortSignal.timeout(600_000)]),
      });
      if (upstream.status >= 300 && upstream.status < 400 && upstream.status !== 304) { await upstream.body?.cancel(); throw new NewAPIError("redirect_rejected", "Gateway redirects are not followed", 502); }
      const responseHeaders = new Headers({ "Cache-Control": "no-store" });
      for (const name of ["content-type", "content-disposition", "content-range", "accept-ranges", "etag", "last-modified", "retry-after", "x-request-id"]) {
        const value = upstream.headers.get(name); if (value) responseHeaders.set(name, value);
      }
      if (upstream.status === 401) await config.store.withLock("session:" + id, async () => {
        const value = await config.store.get("session:" + id);
        if (sessionRecord(value) && value.tokens.access_token === token) await config.store.delete("session:" + id);
      });
      return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
    } catch (error) {
      const known = error instanceof NewAPIError;
      return Response.json({ error: { code: known ? error.code : "bff_error", message: known ? error.message : "BFF request failed" } }, { status: known ? (error.status >= 400 ? error.status : 400) : 500, headers: { "Cache-Control": "no-store" } });
    }
  }
  async function webSocketTarget(request: Request): Promise<{ url: string; headers: Record<string, string> }> {
    checkOrigin(request);
    const incoming = new URL(request.url);
    if (incoming.origin !== origin || incoming.pathname !== prefix + "/ws") throw new NewAPIError("invalid_path", "Unexpected WebSocket endpoint", 400);
    const path = incoming.searchParams.get("path");
    if (!path || !["/v1/realtime", "/v1/responses"].includes(path.split("?")[0])) throw new NewAPIError("unsupported", "Unsupported WebSocket endpoint", 400);
    const token = await accessToken(request), url = gatewayURL(config.baseUrl, path);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    return { url: url.href, headers: { Authorization: `Bearer ${token}` } };
  }
  function forRequest(request: Request) { return new GatewayAPI(createTransport({ baseUrl: config.baseUrl, fetch: config.fetch, accessToken: () => accessToken(request) })); }
  return { handle, webSocketTarget, forRequest };
}
