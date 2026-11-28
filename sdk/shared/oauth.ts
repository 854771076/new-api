import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";
import { createTransport } from "./api.js";
import { assertSecureURL, gatewayURL, NewAPIError } from "./types.js";
import type { TokenResponse, TokenSession, UserInfo } from "./types.js";

export interface OAuthConfig {
  baseUrl: string;
  clientId: string;
  redirectUri: string;
  clientSecret?: string;
  fetch?: typeof fetch;
}
export interface AuthorizationTransaction {
  state: string; nonce: string; verifier: string; expiresAt: number;
  issuer: string; clientId: string; redirectUri: string; scope: string;
}
export interface DiscoveryDocument {
  issuer: string; authorization_endpoint: string; token_endpoint: string;
  userinfo_endpoint: string; jwks_uri: string; end_session_endpoint: string;
  revocation_endpoint: string; introspection_endpoint: string;
}
export function randomValue(): string {
  return base64URL(crypto.getRandomValues(new Uint8Array(32)));
}
export function base64URL(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function tokenSession(tokens: TokenResponse): TokenSession {
  if (!tokens || typeof tokens.access_token !== "string" || !tokens.access_token || tokens.token_type !== "Bearer" || !Number.isSafeInteger(tokens.expires_in) || tokens.expires_in <= 0 || typeof tokens.scope !== "string" || (tokens.refresh_token !== undefined && (typeof tokens.refresh_token !== "string" || !tokens.refresh_token))) {
    throw new NewAPIError("invalid_token_response", "Gateway returned an invalid token response");
  }
  return { ...tokens, expiresAt: Date.now() + tokens.expires_in * 1000 };
}

export class OAuthClient {
  private discovery?: Promise<DiscoveryDocument>;
  private jwks?: ReturnType<typeof createRemoteJWKSet>;
  readonly issuer: string;
  constructor(readonly config: OAuthConfig) {
    assertSecureURL(config.baseUrl);
    gatewayURL(config.baseUrl, "/");
    assertSecureURL(config.redirectUri);
    if (!config.clientId) throw new NewAPIError("invalid_configuration", "clientId is required");
    this.issuer = config.baseUrl.replace(/\/$/, "");
  }
  async discover(): Promise<DiscoveryDocument> {
    if (!this.discovery) {
      this.discovery = (async () => {
        const response = await createTransport({ baseUrl: this.issuer, fetch: this.config.fetch })("/.well-known/openid-configuration");
        const doc = await response.json() as DiscoveryDocument;
        if (doc.issuer !== this.issuer) throw new NewAPIError("issuer_mismatch", "Discovery issuer does not match the configured gateway");
        for (const field of ["authorization_endpoint", "token_endpoint", "userinfo_endpoint", "jwks_uri", "end_session_endpoint", "revocation_endpoint", "introspection_endpoint"] as const) {
          if (typeof doc[field] !== "string" || new URL(doc[field]).origin !== new URL(this.issuer).origin) throw new NewAPIError("invalid_discovery", "Discovery endpoints must belong to the configured gateway");
          assertSecureURL(doc[field]);
        }
        return doc;
      })().catch(error => { this.discovery = undefined; throw error; });
    }
    return this.discovery;
  }
  async begin(scope = "openid profile email api:read api:write"): Promise<{ url: string; transaction: AuthorizationTransaction }> {
    if (!scope.split(/\s+/).includes("openid")) throw new NewAPIError("invalid_scope", "Login requires the openid scope");
    const doc = await this.discover();
    const transaction: AuthorizationTransaction = {
      state: randomValue(), nonce: randomValue(), verifier: randomValue(), expiresAt: Date.now() + 300_000,
      issuer: this.issuer, clientId: this.config.clientId, redirectUri: this.config.redirectUri, scope,
    };
    const challenge = base64URL(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(transaction.verifier))));
    const url = new URL(doc.authorization_endpoint);
    url.search = new URLSearchParams({
      response_type: "code", client_id: this.config.clientId, redirect_uri: this.config.redirectUri,
      scope, state: transaction.state, nonce: transaction.nonce, code_challenge: challenge, code_challenge_method: "S256",
    }).toString();
    return { url: url.href, transaction };
  }
  /** The caller must atomically consume the browser-bound transaction before calling complete. */
  async complete(callback: string, transaction: AuthorizationTransaction): Promise<{ tokens: TokenSession; user: UserInfo }> {
    const url = new URL(callback), redirect = new URL(this.config.redirectUri);
    for (const key of new Set(redirect.searchParams.keys())) {
      if (JSON.stringify(url.searchParams.getAll(key)) !== JSON.stringify(redirect.searchParams.getAll(key))) throw new NewAPIError("invalid_transaction", "Callback does not preserve the registered redirect parameters");
    }
    if (!transaction || !Number.isFinite(transaction.expiresAt) || transaction.expiresAt <= Date.now() || ![transaction.state, transaction.nonce, transaction.verifier].every(value => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value)) || transaction.issuer !== this.issuer || transaction.clientId !== this.config.clientId || transaction.redirectUri !== this.config.redirectUri || url.origin !== redirect.origin || url.pathname !== redirect.pathname || url.searchParams.getAll("state").length !== 1 || url.searchParams.get("state") !== transaction.state) {
      throw new NewAPIError("invalid_transaction", "Login transaction is missing, expired or does not match the callback");
    }
    if (url.searchParams.has("iss") && url.searchParams.get("iss") !== this.issuer) throw new NewAPIError("issuer_mismatch", "Unexpected authorization issuer");
    if (url.searchParams.has("error")) throw new NewAPIError("authorization_denied", "Authorization was not completed");
    if (url.searchParams.getAll("code").length !== 1 || !url.searchParams.get("code")) throw new NewAPIError("invalid_callback", "An authorization code is required");
    const tokens = await this.token(new URLSearchParams({ grant_type: "authorization_code", code: url.searchParams.get("code")!, redirect_uri: this.config.redirectUri, code_verifier: transaction.verifier }));
    if (!tokens.id_token) throw new NewAPIError("invalid_id_token", "Login did not return an ID token");
    const claims = await this.verifyIDToken(tokens.id_token, transaction.nonce);
    if (typeof claims.at_hash === "string") {
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(tokens.access_token)));
      if (claims.at_hash !== base64URL(digest.slice(0, digest.length / 2))) throw new NewAPIError("invalid_id_token", "ID token is not bound to the access token");
    }
    const user = await this.userinfo(tokens.access_token);
    if (user.sub !== claims.sub) throw new NewAPIError("subject_mismatch", "UserInfo subject does not match the ID token");
    return { tokens, user };
  }
  async verifyIDToken(idToken: string, nonce?: string): Promise<Record<string, unknown> & { sub: string }> {
    const doc = await this.discover();
    this.jwks ??= createRemoteJWKSet(new URL(doc.jwks_uri), {
      [customFetch]: (url, init) => (this.config.fetch ?? fetch)(url, { ...init, credentials: "omit" }),
    });
    try {
      const { payload } = await jwtVerify(idToken, this.jwks, {
        issuer: this.issuer, audience: this.config.clientId, algorithms: ["RS256"],
        requiredClaims: ["exp", "iat", "sub"], clockTolerance: 5,
      });
      if (typeof payload.sub !== "string" || !payload.sub || !Number.isFinite(payload.iat) || payload.iat! > Date.now() / 1000 + 5 || (nonce !== undefined && payload.nonce !== nonce) || (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== this.config.clientId) || (payload.azp !== undefined && payload.azp !== this.config.clientId)) throw new Error("Invalid binding");
      return { ...payload, sub: payload.sub };
    } catch { throw new NewAPIError("invalid_id_token", "ID token validation failed"); }
  }
  private async token(body: URLSearchParams): Promise<TokenSession> {
    body.set("client_id", this.config.clientId);
    if (this.config.clientSecret) body.set("client_secret", this.config.clientSecret);
    const response = await createTransport({ baseUrl: this.issuer, fetch: this.config.fetch })("/oauth/token", { method: "POST", body, timeoutMs: 30_000 });
    return tokenSession(await response.json() as TokenResponse);
  }
  refresh(refreshToken: string) { return this.token(new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken })); }
  async revoke(refreshToken: string): Promise<void> {
    const body = new URLSearchParams({ token: refreshToken, token_type_hint: "refresh_token", client_id: this.config.clientId });
    if (this.config.clientSecret) body.set("client_secret", this.config.clientSecret);
    await createTransport({ baseUrl: this.issuer, fetch: this.config.fetch })("/oauth/revoke", { method: "POST", body, timeoutMs: 30_000 });
  }
  async introspect(token: string): Promise<Record<string, unknown>> {
    if (!this.config.clientSecret) throw new NewAPIError("unsupported", "Introspection requires a confidential client");
    const body = new URLSearchParams({ token, client_id: this.config.clientId, client_secret: this.config.clientSecret });
    const response = await createTransport({ baseUrl: this.issuer, fetch: this.config.fetch })("/oauth/introspect", { method: "POST", body, timeoutMs: 30_000 });
    return response.json() as Promise<Record<string, unknown>>;
  }
  async userinfo(token: string): Promise<UserInfo> {
    const response = await createTransport({ baseUrl: this.issuer, accessToken: token, fetch: this.config.fetch })("/oauth/userinfo");
    const user = await response.json() as UserInfo;
    if (!user || typeof user.sub !== "string" || !user.sub) throw new NewAPIError("invalid_response", "UserInfo requires a subject");
    return user;
  }
  logoutURL(idTokenHint: string, postLogoutRedirectUri: string): string {
    assertSecureURL(postLogoutRedirectUri);
    const url = gatewayURL(this.issuer, "/oauth/logout");
    url.search = new URLSearchParams({ id_token_hint: idTokenHint, post_logout_redirect_uri: postLogoutRedirectUri }).toString();
    return url.href;
  }
}
