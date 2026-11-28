import { gatewayURL, NewAPIError } from "./types.js";
import type { Capabilities, CheckoutResult, LogPage, ObjectBody, RequestOptions, SSEEvent, Task, TaskArtifacts, TaskReference, UserInfo } from "./types.js";

export type Transport = (path: string, options?: RequestOptions) => Promise<Response>;
export interface TransportConfig {
  baseUrl: string;
  fetch?: typeof fetch;
  accessToken?: string | (() => Promise<string> | string);
  credentials?: RequestCredentials;
  timeoutMs?: number;
}

export function createTransport(config: TransportConfig): Transport {
  gatewayURL(config.baseUrl, "/");
  return async (path, options = {}) => {
    const url = gatewayURL(config.baseUrl, path);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const headers = new Headers(options.headers);
    // Credentials are owned by the transport, never by plugin metadata or callers.
    for (const name of ["Authorization", "Cookie", "Proxy-Authorization", "X-Api-Key", "X-Goog-Api-Key", "Mj-Api-Secret"]) headers.delete(name);
    const token = typeof config.accessToken === "function" ? await config.accessToken() : config.accessToken;
    if (token) headers.set("Authorization", `Bearer ${token}`);
    let body: BodyInit | undefined;
    if (options.body !== undefined) {
      if (typeof options.body === "string" || options.body instanceof FormData || options.body instanceof URLSearchParams || options.body instanceof Blob) {
        body = options.body;
        if (body instanceof FormData) headers.delete("Content-Type");
      } else {
        body = JSON.stringify(options.body);
        headers.set("Content-Type", "application/json");
      }
    }
    const timeout = options.timeoutMs ?? config.timeoutMs ?? 600_000;
    const timeoutSignal = AbortSignal.timeout(timeout);
    const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
    let response: Response;
    try {
      response = await (config.fetch ?? fetch)(url, {
        method: options.method ?? (body === undefined ? "GET" : "POST"), body, headers,
        credentials: config.credentials ?? "omit", redirect: "manual", signal,
      });
    } catch (error) {
      if (signal.aborted) throw new NewAPIError(options.signal?.aborted ? "aborted" : "timeout", "Request stopped; submitted work may still be running");
      throw new NewAPIError("network_error", "Unable to reach new-api");
    }
    if (response.status >= 300 && response.status < 400 && response.status !== 304) {
      await response.body?.cancel();
      throw new NewAPIError("redirect_rejected", "Gateway redirects are not followed with credentials", response.status);
    }
    if (!response.ok && response.status !== 304) {
      let data: Record<string, unknown> = {};
      try {
        const parsed: unknown = await response.json();
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
      } catch { /* Non-JSON upstream errors keep their HTTP status. */ }
      const detail = data.error;
      const nested = detail && typeof detail === "object" ? detail as Record<string, unknown> : data;
      const code = typeof detail === "string" ? detail : String(nested.code ?? nested.type ?? "http_error");
      const message = String(nested.message ?? data.error_description ?? `new-api returned HTTP ${response.status}`);
      throw new NewAPIError(code, message, response.status, response.headers.get("x-request-id") ?? undefined, response.headers.get("retry-after") ?? undefined);
    }
    return response;
  };
}

export async function* readSSE(response: Response): AsyncGenerator<SSEEvent> {
  if (!response.headers.get("content-type")?.includes("text/event-stream") || !response.body) {
    await response.body?.cancel();
    throw new NewAPIError("invalid_stream", "Expected a server-sent event response");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "", event = "message", id: string | undefined;
  let data: string[] = [];
  try {
    for (;;) {
      const chunk = await reader.read();
      buffer += decoder.decode(chunk.value, { stream: !chunk.done });
      if (buffer.length + data.reduce((n, item) => n + item.length, 0) > 64 * 1024 * 1024) throw new NewAPIError("stream_limit", "SSE event exceeds 64 MiB");
      let match: RegExpExecArray | null;
      while ((match = (chunk.done ? /\r\n|\r|\n/ : /\r\n|\r(?!$)|\n/).exec(buffer))) {
        const line = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        if (line === "") {
          if (data.length) yield { event, data: data.join("\n"), ...(id === undefined ? {} : { id }) };
          event = "message"; data = [];
          continue;
        }
        if (line.startsWith(":")) continue;
        const split = line.indexOf(":");
        const field = split === -1 ? line : line.slice(0, split);
        const value = split === -1 ? "" : line.slice(split + 1).replace(/^ /, "");
        if (field === "data") data.push(value);
        if (field === "event") event = value || "message";
        if (field === "id" && !value.includes("\0")) id = value;
      }
      if (chunk.done) {
        if (buffer || data.length) throw new NewAPIError("stream_interrupted", "SSE stream ended inside an event");
        return;
      }
    }
  } catch (error) {
    if (error instanceof NewAPIError) throw error;
    throw new NewAPIError("stream_interrupted", "Stream interrupted; submitted work may still be running");
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export class GatewayAPI {
  constructor(public readonly request: Transport) {}
  async json<T = ObjectBody>(path: string, options?: RequestOptions): Promise<T> {
    const response = await this.request(path, options);
    try { return await response.json() as T; }
    catch { throw new NewAPIError("invalid_response", "Expected a JSON response", response.status); }
  }
  async *stream(path: string, options?: RequestOptions) { yield* readSSE(await this.request(path, options)); }
  userinfo(options?: RequestOptions) { return this.json<UserInfo>("/oauth/userinfo", options); }
  models(options?: RequestOptions) { return this.json<{ data: { id: string; [key: string]: unknown }[] }>("/v1/models", options); }
  model(id: string, options?: RequestOptions) { return this.json(`/v1/models/${encodeURIComponent(id)}`, options); }
  capabilities(options?: RequestOptions) { return this.json<Capabilities>("/v1/capabilities", options); }
  pricing(options?: RequestOptions) { return this.json("/oauth/pricing", options); }
  plans(options?: RequestOptions) { return this.json<{ plans: ObjectBody[] }>("/oauth/subscription/plans", options); }
  products(options?: RequestOptions) { return this.json<{ products: ObjectBody[] }>("/oauth/products", options); }
  paymentMethods(options?: RequestOptions) { return this.json<{ payment_methods: string[] }>("/oauth/payment/methods", options); }
  order(kind: "topup" | "subscription" | "product", id: string, options?: RequestOptions) { return this.json<{ order_id: string; kind: string; status: string; completed_at: number }>(`/oauth/orders/${kind}/${encodeURIComponent(id)}`, options); }
  logs(page = 1, pageSize = 20, options?: RequestOptions) { return this.json<LogPage>("/oauth/logs", { ...options, query: { page, page_size: pageSize } }); }
  topup(body: ObjectBody, options?: RequestOptions) { return this.json<CheckoutResult>("/oauth/topup/checkout", { ...options, method: "POST", body }); }
  purchasePlan(body: ObjectBody, options?: RequestOptions) { return this.json<CheckoutResult>("/oauth/subscription/checkout", { ...options, method: "POST", body }); }
  purchaseProduct(body: ObjectBody, options?: RequestOptions) { return this.json<CheckoutResult>("/oauth/products/checkout", { ...options, method: "POST", body }); }
  chat(body: ObjectBody, options?: RequestOptions) { return this.json("/v1/chat/completions", { ...options, method: "POST", body }); }
  chatStream(body: ObjectBody, options?: RequestOptions) { return this.stream("/v1/chat/completions", { ...options, method: "POST", body: { ...body, stream: true } }); }
  response(body: ObjectBody, options?: RequestOptions) { return this.json("/v1/responses", { ...options, method: "POST", body }); }
  responseStream(body: ObjectBody, options?: RequestOptions) { return this.stream("/v1/responses", { ...options, method: "POST", body: { ...body, stream: true } }); }
  embeddings(body: ObjectBody, options?: RequestOptions) { return this.json("/v1/embeddings", { ...options, method: "POST", body }); }
  rerank(body: ObjectBody, options?: RequestOptions) { return this.json("/v1/rerank", { ...options, method: "POST", body }); }
  image(body: ObjectBody, options?: RequestOptions) { return this.json("/v1/images/generations", { ...options, method: "POST", body }); }
  editImage(body: ObjectBody | FormData, options?: RequestOptions) { return this.json("/v1/images/edits", { ...options, method: "POST", body }); }
  video(body: ObjectBody | FormData, options?: RequestOptions) { return this.json("/v1/videos", { ...options, method: "POST", body }); }
  remixVideo(id: string, body: ObjectBody | FormData, options?: RequestOptions) { return this.json(`/v1/videos/${encodeURIComponent(id)}/remix`, { ...options, method: "POST", body }); }
  transcribe(body: FormData, options?: RequestOptions) { return this.request("/v1/audio/transcriptions", { ...options, method: "POST", body }); }
  translateAudio(body: FormData, options?: RequestOptions) { return this.request("/v1/audio/translations", { ...options, method: "POST", body }); }
  transcriptionTask(body: ObjectBody | FormData, options?: RequestOptions) { return this.json("/v1/audio/transcriptions/tasks", { ...options, method: "POST", body }); }
  speech(body: ObjectBody, options?: RequestOptions) { return this.request("/v1/audio/speech", { ...options, method: "POST", body }); }
  submitTask(pluginKey: string, body: ObjectBody, options?: RequestOptions) { return this.json(`/v1/tasks/${encodeURIComponent(pluginKey)}`, { ...options, method: "POST", body }); }
  task(id: string, options?: RequestOptions) { return this.json<Task>(`/v1/tasks/${encodeURIComponent(id)}`, options); }
  artifacts(id: string, options?: RequestOptions) { return this.json<TaskArtifacts>(`/v1/tasks/${encodeURIComponent(id)}/artifacts`, options); }
  artifact(id: string, key: string, options?: RequestOptions) { return this.request(`/v1/tasks/${encodeURIComponent(id)}/artifacts/${encodeURIComponent(key)}/content`, options); }
  videoContent(id: string, options?: RequestOptions) { return this.request(`/v1/videos/${encodeURIComponent(id)}/content`, options); }
  retrieve(reference: TaskReference, options?: RequestOptions): Promise<ObjectBody> {
    const id = encodeURIComponent(reference.id);
    const path = reference.kind === "task" ? `/v1/tasks/${id}` : reference.kind === "response" ? `/v1/responses/${id}` : reference.kind === "video" ? `/v1/videos/${id}` : reference.kind === "transcription" ? `/v1/audio/transcriptions/tasks/${id}` : reference.path;
    if (!path) throw new NewAPIError("invalid_task_reference", "Native task references require a query path");
    return this.json(path, options);
  }
  async wait(reference: TaskReference, options: { signal?: AbortSignal; timeoutMs?: number; intervalMs?: number; onProgress?: (task: ObjectBody) => void } = {}): Promise<ObjectBody> {
    const timeoutMs = options.timeoutMs ?? 600_000, interval = options.intervalMs ?? 2_000;
    if (!Number.isFinite(interval) || interval < 100 || !Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new NewAPIError("invalid_poll_options", "Polling requires a positive timeout and an interval of at least 100 ms");
    const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    for (;;) {
      signal.throwIfAborted();
      const task = await this.retrieve(reference, { signal, timeoutMs });
      options.onProgress?.(task);
      const status = String(task.status ?? "");
      if (["SUCCESS", "completed", "succeeded"].includes(status)) return task;
      if (["FAILURE", "failed", "cancelled", "canceled", "incomplete"].includes(status)) throw new NewAPIError("task_failed", String(task.fail_reason ?? "Task did not complete successfully"));
      if (!["NOT_START", "SUBMITTED", "QUEUED", "IN_PROGRESS", "queued", "pending", "in_progress"].includes(status)) throw new NewAPIError("unknown_task_status", "Use the plugin query response directly for a native status format");
      await new Promise<void>((resolve, reject) => {
        const abort = () => { clearTimeout(timer); reject(signal.reason); };
        const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, interval);
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      });
    }
  }
}
