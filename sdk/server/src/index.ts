export * from "../../shared/types.js";
export { GatewayAPI, readSSE } from "../../shared/api.js";
export { OAuthClient } from "../../shared/oauth.js";
export type { OAuthConfig, AuthorizationTransaction, DiscoveryDocument } from "../../shared/oauth.js";
export { createBFF } from "./bff.js";
export type { BFFConfig, SessionStore, BFFSession } from "./bff.js";
import { createTransport, GatewayAPI } from "../../shared/api.js";
import { assertSecureURL, gatewayURL, NewAPIError } from "../../shared/types.js";

export interface ServerClientConfig {
  baseUrl: string;
  accessToken: string | (() => Promise<string> | string);
  fetch?: typeof fetch;
  timeoutMs?: number;
}
export function createServerClient(config: ServerClientConfig): GatewayAPI {
  assertSecureURL(config.baseUrl);
  return new GatewayAPI(createTransport(config));
}
export function openWebSocket<T>(config: ServerClientConfig, path: string, connect: (url: string, headers: Record<string, string>) => T): Promise<T> {
  assertSecureURL(config.baseUrl);
  const url = gatewayURL(config.baseUrl, path);
  if (!["/v1/realtime", "/v1/responses"].includes(path.split("?")[0])) throw new NewAPIError("unsupported", "Only realtime and Responses WebSocket endpoints are supported");
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return Promise.resolve(typeof config.accessToken === "function" ? config.accessToken() : config.accessToken).then(token => {
    if (!token) throw new NewAPIError("unauthenticated", "An access token is required");
    return connect(url.href, { Authorization: `Bearer ${token}` });
  });
}
