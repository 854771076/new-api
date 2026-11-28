# Relay Standard (SDK gateway calls)

Read `sdk.md` before wiring gateway traffic. Both SDKs expose the same `GatewayAPI`; use its named methods and keep app-specific validation and business state. OAuth access tokens belong on relay and `/oauth/*` endpoints; they are rejected by dashboard `/api/*` endpoints.

## Server / Supabase session

```ts
import 'server-only';
import { createServerClient, NewAPIError } from '@new-api/server-sdk';
import { getGatewayAccessToken } from '@/lib/gateway-session';

const api = createServerClient({
  baseUrl: process.env.GATEWAY_BASE_URL!,
  accessToken: () => getGatewayAccessToken(),
  fetch: (input, init) => fetch(input, { ...init, cache: 'no-store' }),
});
const models = await api.models();
const capabilities = await api.capabilities();
// After validating a user generation request:
// const result = await api.chat({ model, messages });
// for await (const event of api.chatStream({ model, messages })) { ... }
```

A new BFF app can delegate the full session/allowlisted proxy contract to `createBFF`, with browser `createBrowserClient({mode:'bff'})`. An existing Supabase app keeps its validated session vault and authenticated business routes and calls the server SDK inside those routes. Do not turn the business API into an unrestricted proxy or replace existing RLS/authorization checks.

## Public browser

Use the authenticated `client.api` from `createBrowserClient({mode:'public', ...})`. Do not hand-attach Authorization headers, import server session code into a Client Component, or copy provider refresh tokens into a second SDK instance. Pure browser mode is appropriate only when the SDK owns that OAuth login.

## Protocols and task recovery

- Named methods cover chat/Responses, embeddings/rerank, images/edits, video and audio. `editImage(FormData)` preserves the multipart boundary.
- Use `submitTask`, `task`, `artifacts`, `artifact`, `retrieve` and `wait` for existing asynchronous task contracts. Save the returned task reference, never a token or signed download URL.
- Native plugin extensions use `json/request/stream` with gateway-relative paths, preserving the provider's parameter contract. Do not generate request fields from billing schemas.
- Re-read `capabilities()` after plugin changes; use the listed compatible generic/native entry points without upgrading the SDK. New incompatible protocols may need a new SDK version.
- BFF plugin namespaces and non-credential protocol headers require explicit `nativePrefixes` and `forwardHeaders`. Never forward Cookie, clientSecret, PAT or arbitrary upstream destinations.
- Use SDK SSE parsing (`stream`/`readSSE`); return response bodies unbuffered where the application's route contract is streaming.

## Errors and billing

Refresh before sending. No automatic replay on 401, timeout, abort or network error, especially generation and purchases. Reauthenticate after 401. Map `NewAPIError` to the app's existing safe error contract while preserving meaningful status/code; do not expose raw upstream bodies or credentials. Log only method, path, status, latency and request id.

A timeout or stopped poll does not cancel work or confirm a refund. OAuth requests settle against the current App's quota and tasks remain scoped to the owner/App. The gateway is the authorization and billing authority; client capability metadata is not permission to call a model. During read-only acceptance do not submit test tasks or checkout requests.
