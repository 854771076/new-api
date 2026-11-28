export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type ObjectBody = Record<string, unknown>;
export interface TokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token?: string;
  id_token?: string;
  scope: string;
}
export interface TokenSession extends TokenResponse { expiresAt: number }
export interface UserInfo {
  sub: string;
  username?: string;
  name?: string;
  email?: string;
  quota?: number;
  used_quota?: number;
  request_count?: number;
  group?: string;
  app_quota?: number;
  app_used_quota?: number;
  subscription?: Record<string, unknown> | null;
}
export interface Task {
  task_id: string;
  platform: string;
  status: "NOT_START" | "SUBMITTED" | "QUEUED" | "IN_PROGRESS" | "SUCCESS" | "FAILURE" | "UNKNOWN";
  progress: string;
  fail_reason: string;
  created_at: number;
  finished_at: number;
}
export interface TaskArtifacts {
  task_id: string;
  artifacts: { key: string; type: string; mime_type?: string; content_url: string }[];
  legacy_content_url?: string;
}
export interface TaskReference {
  kind: "task" | "response" | "video" | "transcription" | "native";
  id: string;
  /** Native tasks supply the plugin's query path. Only gateway paths are accepted. */
  path?: string;
}
export interface Capabilities {
  schema_version: number;
  generation: number;
  models: string[];
  protocols: { name: string; operations: { name: string; methods: string[]; path: string; body_kinds: string[] }[] }[];
  plugins: {
    key: string; version: string; models: string[];
    protocols: { name: string; supports?: string[]; models?: string[] }[];
    routes: { method: string; path: string; type: string; task_id_param?: string; retain_result?: boolean; models?: string[] }[];
  }[];
}
export interface CheckoutResult extends ObjectBody {
  status: "success" | "pending";
  order_id?: string;
  checkout_url?: string;
  payment_method?: string;
}
export interface LogPage {
  total: number; page: number; page_size: number;
  items: Record<string, unknown>[];
}
export interface RequestOptions {
  method?: string;
  body?: ObjectBody | FormData | URLSearchParams | Blob | string;
  headers?: HeadersInit;
  query?: Record<string, string | number | boolean | undefined>;
  signal?: AbortSignal;
  timeoutMs?: number;
}
export interface SSEEvent { event: string; data: string; id?: string }
export class NewAPIError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status = 0,
    public readonly requestId?: string,
    public readonly retryAfter?: string,
  ) { super(message); this.name = "NewAPIError"; }
}
export function gatewayURL(baseUrl: string, path: string): URL {
  const base = new URL(baseUrl);
  if (base.username || base.password || base.search || base.hash || !["http:", "https:"].includes(base.protocol)) {
    throw new NewAPIError("invalid_configuration", "Expected an HTTP(S) base URL without credentials, query or fragment");
  }
  if (!path.startsWith("/") || path.startsWith("//") || /[\\\r\n#]/.test(path) || /%(?:2f|5c|2e)/i.test(path.split("?")[0])) {
    throw new NewAPIError("invalid_path", "Expected a gateway-relative path");
  }
  const root = base.pathname.replace(/\/$/, "");
  const url = new URL(base.origin + root + path);
  if (url.origin !== base.origin || !url.pathname.startsWith(root + "/")) {
    throw new NewAPIError("invalid_path", "Path escapes the configured gateway");
  }
  return url;
}
export function assertSecureURL(value: string): void {
  const url = new URL(value);
  if (url.username || url.password || url.hash) throw new NewAPIError("invalid_configuration", "URL credentials and fragments are not allowed");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
    throw new NewAPIError("insecure_transport", "HTTPS is required except on loopback development origins");
  }
}
