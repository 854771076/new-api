# Relay Standard (SDK gateway calls)

Read `sdk.md` before wiring gateway traffic. Both SDKs expose the same `GatewayAPI`; use its named methods and keep app-specific validation and business state. OAuth access tokens belong on relay and `/oauth/*` endpoints; they are rejected by dashboard `/api/*` endpoints.

All AI traffic goes to `/v1/*` on the gateway. Prefer a trusted app backend that validates the Supabase session and attaches the mapped user's backend-held `sk-...` API key. Use the fixed App configuration and trusted ownership mapping, not a key or user ID supplied by the browser. Stream the upstream body and preserve errors; no admin PAT, Supabase credential or browser cookie is forwarded to relay.

Ordinary platform keys spend platform quota. This branch enforces immutable App-bound proxy keys against the App wallet and policy; verify deployed support. API keys do not use `/oauth/token` refresh; revoked-key errors require explicit backend key management, not an automatic generation retry.

The target proxy path uses dedicated proxy users and **balance-only** App funding. Do not reuse OAuth user IDs or select/fall back to App/platform subscriptions, even on a dual-mode App or if a residual subscription exists. Key quota limits only cap spending. Normal rotation creates a replacement, saves/verifies it on the App backend, switches use, then revokes the old key; track an operation ID and recover interrupted steps without a cross-system atomicity claim. Emergency revocation is immediate and separate; accepted tasks still settle independently.

Rotation must preserve one logical spending budget across old/new credentials: lifetime/remaining limits, periodic usage and in-flight reservations, settlement and refunds. A new key ID or one-time copy of counters must not reset or duplicate the budget. With cap 100 and usage 90, only 10 remains across both keys, including concurrent requests and late old-key settlement; retries cannot double reserve/refund. If the deployed server cannot preserve this continuity, reject rotation of budget-bound keys explicitly. This adds no wallet and does not claim the independent quota-rule development is shipped.

This file is the contract behind **Step 3** of `../../SKILL.md`. The code examples and OAuth-refresh rules below describe the existing **OAuth path**, including its BFF variant. An OAuth access token is not a dashboard credential: do not send it to `/api/*`.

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

Model access per OAuth app is bounded by the app's whitelist; see **Model
Whitelist per App** in `../../SKILL.md`.

## Timed proxy membership rules

Use the specified-user quota/cancel contract in `api-contract.md`. Rule dates enforce an enabled key's new-request admission and do not fund wallets or enable proxy subscriptions. Disabling/unbinding removes restrictions. Each key has independent calendar usage; rule-bound rotation remains unsupported. Cancel pending replacements before binding, and never revive a cancelled operation. Admission snapshots preserve the original budget through rule edits, expiry, deletion and task recovery; legacy snapshots cannot supplement reservations. A task stranded before a confirmed upstream result remains `SUBMITTING` for explicit reconciliation, without automatic repeat work or refunds. The reference admin BFF pins native mapping and App; ordinary consumers cannot write paid entitlement gates.
