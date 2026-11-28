export * from "../../shared/types.js";
export { GatewayAPI, readSSE } from "../../shared/api.js";
import { createTransport, GatewayAPI } from "../../shared/api.js";
import { OAuthClient } from "../../shared/oauth.js";
import type { AuthorizationTransaction } from "../../shared/oauth.js";
import { assertSecureURL, gatewayURL, NewAPIError } from "../../shared/types.js";
import type { TokenSession, UserInfo } from "../../shared/types.js";

export type AuthState = "anonymous" | "authorizing" | "authenticated" | "refreshing" | "reauthentication_required";
export type BrowserClientConfig = {
  mode: "public"; baseUrl: string; clientId: string; redirectUri: string; scope?: string; fetch?: typeof fetch;
} | { mode: "bff"; bffUrl: string; fetch?: typeof fetch };

export function createBrowserClient(config: BrowserClientConfig) {
  if ("clientSecret" in config) throw new NewAPIError("invalid_configuration", "Browser clients must never receive clientSecret");
  const listeners = new Set<(state: AuthState) => void>();
  let state: AuthState = "anonymous", user: UserInfo | undefined, tokens: TokenSession | undefined;
  let csrfToken: string | undefined, refreshing: Promise<TokenSession> | undefined;
  let generation = 0, lifecycle = new AbortController();
  const oauth = config.mode === "public" ? new OAuthClient(config) : undefined;
  const bffUrl = config.mode === "bff" ? new URL(config.bffUrl, location.origin).href.replace(/\/$/, "") : undefined;
  if (bffUrl && new URL(bffUrl).origin !== location.origin) throw new NewAPIError("invalid_configuration", "BFF must share the application's origin");
  const transactionKey = config.mode === "public" ? `new-api:login:${config.baseUrl}:${config.clientId}` : "";
  function emit(next: AuthState) { state = next; for (const listener of listeners) listener(state); }
  function clear(next: AuthState = "anonymous") {
    generation++; lifecycle.abort(); lifecycle = new AbortController();
    tokens = undefined; user = undefined; csrfToken = undefined; refreshing = undefined; emit(next);
  }
  async function bffSession() {
    const current = generation;
    const response = await createTransport({ baseUrl: bffUrl!, fetch: config.fetch, credentials: "same-origin" })("/session", { signal: lifecycle.signal });
    const result = await response.json() as { user: UserInfo; csrfToken: string; expiresAt: number };
    if (current !== generation) throw new NewAPIError("session_changed", "Account changed during session restore");
    if (typeof result.csrfToken !== "string" || typeof result.user?.sub !== "string") throw new NewAPIError("invalid_response", "Invalid BFF session response");
    user = result.user; csrfToken = result.csrfToken; emit("authenticated");
    return user;
  }
  async function accessToken(): Promise<string> {
    if (!tokens) throw new NewAPIError("unauthenticated", "Sign in to continue", 401);
    if (tokens.expiresAt - Date.now() > 60_000) return tokens.access_token;
    const current = generation;
    let pending = refreshing;
    if (!pending) {
      const refreshToken = tokens.refresh_token;
      if (!refreshToken) { clear("reauthentication_required"); throw new NewAPIError("unauthenticated", "Sign in again", 401); }
      pending = refreshing = (async () => {
        try {
          const next = await oauth!.refresh(refreshToken);
          if (generation === current) { tokens = next; emit("authenticated"); }
          return next;
        } catch (error) { if (generation === current) clear("reauthentication_required"); throw error; }
        finally { if (generation === current) refreshing = undefined; }
      })();
      emit("refreshing");
    }
    const next = await pending;
    if (generation !== current) throw new NewAPIError("session_changed", "Account changed during refresh");
    return next.access_token;
  }
  const transport = createTransport({
    baseUrl: bffUrl ? bffUrl + "/proxy" : config.mode === "public" ? config.baseUrl : "",
    fetch: config.fetch, credentials: bffUrl ? "same-origin" : "omit",
    accessToken: bffUrl ? undefined : accessToken,
  });
  const api = new GatewayAPI(async (path, options = {}) => {
    const current = generation;
    try {
      if (bffUrl && !csrfToken) await bffSession();
      const headers = new Headers(options.headers);
      if (bffUrl && csrfToken) headers.set("x-newapi-csrf", csrfToken);
      const signal = options.signal ? AbortSignal.any([options.signal, lifecycle.signal]) : lifecycle.signal;
      const response = await transport(path, { ...options, signal, headers });
      if (generation !== current) { await response.body?.cancel(); throw new NewAPIError("session_changed", "Account changed during request"); }
      return response;
    } catch (error) {
      if (generation === current && error instanceof NewAPIError && error.status === 401) clear("reauthentication_required");
      throw error;
    }
  });
  async function login(): Promise<string> {
    if (tokens || (bffUrl && csrfToken)) await logout();
    clear(); emit("authorizing");
    const current = generation;
    try {
      if (oauth) {
        const flow = await oauth.begin(config.mode === "public" ? config.scope : undefined);
        if (current !== generation) throw new NewAPIError("session_changed", "Account changed during login");
        // Only the short-lived authorization transaction survives the redirect, never tokens.
        sessionStorage.setItem(transactionKey, JSON.stringify(flow.transaction));
        return flow.url;
      }
      const response = await createTransport({ baseUrl: bffUrl!, fetch: config.fetch, credentials: "same-origin" })("/login", { method: "POST" });
      const result = await response.json() as { url: string };
      if (current !== generation) throw new NewAPIError("session_changed", "Account changed during login");
      if (typeof result.url !== "string") throw new NewAPIError("invalid_response", "Invalid login response");
      assertSecureURL(result.url);
      return result.url;
    } catch (error) { if (current === generation) clear(); throw error; }
  }
  async function handleCallback(callback = location.href): Promise<UserInfo> {
    if (!oauth) return bffSession();
    const stored = sessionStorage.getItem(transactionKey);
    sessionStorage.removeItem(transactionKey);
    if (!stored) throw new NewAPIError("invalid_transaction", "Login transaction missing or already consumed");
    clear(); const current = generation;
    try {
      const transaction = JSON.parse(stored) as AuthorizationTransaction;
      const result = await oauth.complete(callback, transaction);
      if (generation !== current) throw new NewAPIError("session_changed", "Account changed during login");
      tokens = result.tokens; user = result.user; emit("authenticated");
      return user;
    } catch (error) { if (generation === current) clear("reauthentication_required"); throw error; }
    finally {
      const clean = new URL(callback); for (const key of ["code", "state", "iss", "error", "error_description"]) clean.searchParams.delete(key);
      if (clean.origin === location.origin) history.replaceState(history.state, "", clean.href);
    }
  }
  async function logout(): Promise<void> {
    if (bffUrl && !csrfToken) {
      try { await bffSession(); }
      catch (error) { if (error instanceof NewAPIError && error.status === 401) { clear(); return; } throw error; }
    }
    let refreshToken = tokens?.refresh_token;
    const pendingRefresh = refreshing, csrf = csrfToken;
    clear(); if (transactionKey) sessionStorage.removeItem(transactionKey);
    if (oauth) {
      // A refresh may already have rotated the grant before its response reaches us.
      try { if (pendingRefresh) refreshToken = (await pendingRefresh).refresh_token ?? refreshToken; }
      finally { if (refreshToken) await oauth.revoke(refreshToken); }
      return;
    }
    if (bffUrl) await createTransport({ baseUrl: bffUrl, fetch: config.fetch, credentials: "same-origin" })("/logout", { method: "POST", headers: { "x-newapi-csrf": csrf ?? "" } });
  }
  function connect(path: string): WebSocket {
    if (!bffUrl) throw new NewAPIError("unsupported", "Browser WebSocket uses BFF mode; tokens are never placed in URLs");
    if (!["/v1/realtime", "/v1/responses"].includes(path.split("?")[0])) throw new NewAPIError("unsupported", "Unsupported WebSocket endpoint");
    const url = gatewayURL(bffUrl, "/ws"); url.searchParams.set("path", path); url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(url);
    const signal = lifecycle.signal, close = () => socket.close();
    signal.addEventListener("abort", close, { once: true });
    socket.addEventListener("close", () => signal.removeEventListener("abort", close), { once: true });
    return socket;
  }
  return {
    api, login, handleCallback, logout, connect,
    async restoreSession() { if (!bffUrl) return undefined; const current = generation; try { return await bffSession(); } catch (error) { if (current === generation) clear("reauthentication_required"); throw error; } },
    get state() { return state; }, get user() { return user; },
    subscribe(listener: (state: AuthState) => void) { listeners.add(listener); listener(state); return () => { listeners.delete(listener); }; },
    dispose() { clear(); listeners.clear(); },
  };
}
