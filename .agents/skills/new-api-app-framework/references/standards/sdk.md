# SDK-first application integration

Use the gateway-hosted `@new-api/server-sdk` and `@new-api/client-sdk` by default. Read `<gateway>/sdk/guide.md` and `<gateway>/sdk/manifest.json` before implementing. Install a fixed version, validate the manifest SHA-256 and keep the lockfile. Do not assume these packages are published to npm.

## Installation

Copy `../../scripts/install-sdk.ts` from this skill into the app's `scripts/` directory. It needs Bun, uses only platform APIs, rejects remote HTTP, follows no redirects, verifies both size and digest before writing, and installs the downloaded packages from `vendor/new-api/`:

```sh
bun run scripts/install-sdk.ts --gateway https://YOUR-GATEWAY --kind both
# A Supabase app with server-owned gateway sessions only needs --kind server.
```

Commit the fixed-version tarballs, `package.json`, and `bun.lock` with the app. This makes the app installable independently of the gateway repository and preserves its pinned SDK after gateway upgrades. Do not use `workspace:`, sibling imports, or a moving browser module URL. The gateway guide describes preserving historical browser modules when upgrading.

An HTML response at `/sdk/manifest.json` means that deployment does not serve SDK assets. Stop SDK installation with an actionable error; deploy the SDK-enabled gateway or use an already verified release archive. Never quietly fall back to a hand-written client. The digest protects download integrity; trust in the release still comes from the configured HTTPS gateway.

## Choose the session owner once

| Application | Gateway integration |
|-------------|---------------------|
| New app with its own backend | Server SDK `createBFF`; browser SDK in `mode: 'bff'` |
| Pure browser app | Browser SDK `mode: 'public'`, public OAuth App with PKCE |
| Existing Supabase `custom:newapi-outfit` login | Supabase owns OIDC login and its session; server SDK uses the app's validated, encrypted gateway token vault |
| Trusted server job | Server SDK `createServerClient` with an appropriate API token or user OAuth token |

Supabase session tokens, provider OAuth tokens, API tokens, and PATs are different credentials. Do not add a second browser OAuth flow just to obtain an SDK client. In the Supabase integration the browser calls the app's authenticated business routes; the server SDK owns gateway HTTP. Do not install an unused client package.

## New BFF application

```ts
// Server only. sessionStore implements the SDK SessionStore contract.
import { createBFF } from '@new-api/server-sdk';
import { sessionStore } from '@/lib/session-store';

export const bff = createBFF({
  baseUrl: process.env.GATEWAY_BASE_URL!,
  clientId: process.env.GATEWAY_CLIENT_ID!,
  clientSecret: process.env.GATEWAY_CLIENT_SECRET!,
  redirectUri: process.env.APP_ORIGIN! + '/newapi/callback',
  appOrigin: process.env.APP_ORIGIN!,
  store: sessionStore,
});
```

Mount the complete `/newapi/*` route tree, including the configured callback, through `bff.handle(request)`. The store must persist the rotated pair encrypted with TTL and serialize `withLock` across every deployed BFF instance. A process-local Map is a local development example, not a Vercel/multi-instance store. Preserve public origin through reverse proxies. Validate authentication and authorization for the app's own business routes separately.

```ts
import { createBrowserClient } from '@new-api/client-sdk';
const client = createBrowserClient({ mode: 'bff', bffUrl: '/newapi' });
// Login button: location.assign(await client.login());
await client.restoreSession();
const user = await client.api.userinfo();
const capabilities = await client.api.capabilities();
// Logout button: await client.logout();
```

The SDK handles PKCE/state/nonce, code exchange, validated ID tokens, refresh, BFF CSRF and logout. Route handlers must not recreate those flows in parallel. The application still owns shared storage, authorization, security headers and any WebSocket upgrade bridge.

## Pure browser application

```ts
import { createBrowserClient } from '@new-api/client-sdk';
const client = createBrowserClient({
  mode: 'public', baseUrl: 'https://YOUR-GATEWAY',
  clientId: 'nac_YOUR_PUBLIC_CLIENT',
  redirectUri: location.origin + '/auth/callback',
});
// Login button: location.assign(await client.login());
// Callback entry, once only: await client.handleCallback();
const models = await client.api.models();
```

Keep one client per active browser session and call `dispose()` on teardown. Do not redeem the callback from a repeated React effect. Tokens stay in instance memory; only the short-lived authorization transaction uses sessionStorage. Reload requires authorization again. No client secret and no browser token persistence. Pure browser WebSocket is unsupported; use a BFF.

## Existing server session / Supabase

```ts
import 'server-only';
import { createServerClient } from '@new-api/server-sdk';
import { getGatewayAccessToken } from '@/lib/gateway-session';

const api = createServerClient({
  baseUrl: process.env.GATEWAY_BASE_URL!,
  accessToken: () => getGatewayAccessToken(),
  fetch: (input, init) => fetch(input, { ...init, cache: 'no-store' }),
});
const user = await api.userinfo();
```

The token function must authenticate the current request, refresh before expiry and atomically save rotated credentials. Supabase does not refresh its custom provider token. Persist the pair only from the successful Supabase callback, remove provider tokens from the Supabase cookie session, and never resurrect a deleted vault from stale provider tokens. Keep the encrypted session store, database lease/CAS, protected identity binding and logout serialization when adapting an existing app. See `identity.md` and `security.md`.

## APIs, plugins and errors

Both packages expose the same `GatewayAPI`: identity, models, capabilities, pricing, App catalog/payments/orders/logs, chat/Responses, images, video, audio, generic tasks, artifacts, polling and native protocols. Use the named methods where practical. Use `json/request/stream` for gateway extensions while retaining app-side input and response validation. Use `readSSE` instead of writing a second stream parser. The gateway remains responsible for authorization and billing.

Read `capabilities()` again after plugins change. Existing generic task/native contracts require no SDK upgrade; new incompatible protocol semantics may require one. Do not derive request types from billing `usageSchema`. BFF native plugin prefixes and extra protocol headers require explicit server configuration (`nativePrefixes`, `forwardHeaders`); never enable unrestricted proxy/header forwarding.

Refresh before a request. No automatic request replay, including on 401, network failure or timeout. Surface `NewAPIError` through the app's safe error mapper; reauthenticate after 401. A stopped request or timed-out poll does not cancel upstream work or prove a refund. Preserve task references for recovery. Only a backend-confirmed successful order proves payment.

## Acceptance

Install from the actual HTTP-hosted fixed-version package URL into a fresh consumer project. Verify installed Node ESM/CJS imports and browser loading. Exercise login → identity/models/capabilities/catalog/logs → refresh → logout, including BFF reload/session restoration where applicable. If the user excludes generation, perform only read-only application calls and authentication operations; do not submit a generation or checkout as a smoke test. Report whether the gateway is local, remote, real or mocked, and distinguish empty catalogs from configured plugin/model availability.

## Separate reference project

AI Outfit is an independent project, no longer shipped inside this skill. For this workspace the default checkout is the sibling `outfit-demo/`; find its `README.md` and `AGENTS.md` there. Do not assume a sibling exists when the skill is installed elsewhere. Ask for the checkout or use the SDK examples above; do not invent a remote repository URL. The skill must remain useful without the demo and must not import demo source or depend on its node_modules.
