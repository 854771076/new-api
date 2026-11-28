# Supabase Standard (CLI 3.x, Auth, RLS, Edge Functions, SSR)

Prefer existing Supabase Auth with a backend-held per-user API-key proxy; read `identity.md` for the current capability gate. The `custom:newapi` setup, provider-bound RLS helpers and `user-sync` examples below implement the existing OAuth reference. Do not run that provider bootstrap or copy those identity predicates for native Supabase proxy mode. That mode needs a protected mapping from verified Supabase project/user and configured App to the gateway user, with equivalent user/App isolation; the runnable reference defaults to proxy mode and includes private account/session bindings and native owner bootstrap.

Dual-mode proxy and OAuth users remain independent: proxy mappings include trusted identity source and dedicated gateway IDs; preserve old OAuth profiles without copying them. Email or a shared Supabase UUID is not permission to merge assets. Reject ambiguous automatically linked identities or isolate identity domains before provisioning. Proxy mode has no subscriptions. Initialize its first admin from an explicitly verified native Supabase UUID using `admin-dashboard.md`'s proxy procedure, without an OAuth login.

A natural person using multiple Apps has a separate proxy gateway user ID per App. The proxy account has immutable App ownership: never create another App's key for that account or reuse it across Apps. Existing OAuth/platform account behavior is unchanged.

Use the controlled provisioning/recovery contract in `identity.md`: a lost gateway response or failed Supabase mapping write must recover the same gateway ID by stable external identity; save the mapping only after gateway success, then initialize keys separately. Ordinary `CreateUser` is insufficient and this branch uses POST /api/app-proxy/users; verify deployed support.

Applies to: **Supabase CLI 3.x**, **`@supabase/ssr` 0.5+**,
**`@supabase/supabase-js` 2.x**, Supabase Postgres 15+, Next.js 15+ App Router.

Official docs: [CLI](https://supabase.com/docs/guides/cli) ·
[Migrations](https://supabase.com/docs/guides/local-development) ·
[Custom OIDC](https://supabase.com/docs/guides/auth/social-login/auth-custom-provider) ·
[RLS](https://supabase.com/docs/guides/database/postgres/row-level-security) ·
[Edge Functions](https://supabase.com/docs/guides/functions) ·
[Next.js SSR auth](https://supabase.com/docs/guides/auth/server-side/nextjs)

Repo background: `../../SKILL.md` (Supabase direct mode),
the independent AI Outfit project's `supabase/migrations/` (locate it via `sdk.md`).

## 1. CLI Workflow and Migrations

```bash
supabase login
supabase link --project-ref <project-ref>
supabase migration new add_business_tables
supabase db query --remote=<ref> --file <app-schema.sql> --yes
supabase db query "select count(*) from outfit.user_profiles"
supabase functions deploy user-sync
supabase secrets set GATEWAY_BASE_URL=https://ai.example.com
```

- **CLI 3.x flag syntax**: ref-taking options use the equals form,
  `--remote=<project-ref>`; the space-separated form is rejected.
- `supabase link` stores the ref under `supabase/.temp/`; verify it with
  `supabase projects list` before any destructive command.
- Schema changes are migrations: `migration new` → review/commit → app-scoped `db query --file`. Use
  `db query` for inspection instead of ad-hoc `psql`.
- Never run `supabase db reset` against a linked remote project; it is local
  only. `supabase status` / `stop` also manage the local stack only.
- `config.toml` cannot declare a custom OIDC provider, and the Management API
  has no provider CRUD; use the Auth admin API (section 2).

Migration order matters because `LANGUAGE sql` bodies resolve table references at
`CREATE` time: tables (every business table carries `client_id text not null`) →
indexes including `(client_id, ...)` → helper functions such as
`current_app_client_id()` → `enable row level security` → policies → grants.
Seeds belong in a `security definer` function executable only by `service_role`.

## 2. Auth: new-api as a Custom OIDC Provider

- Identifier **must** start with `custom:` — use exactly `custom:newapi-outfit`.
- `issuer` **must** equal the gateway's public base URL byte for byte, without a
  trailing slash, matching `<gateway>/.well-known/openid-configuration`.
- The gateway OAuth app must be a **public client** (`public_client = true`), so
  PKCE is enforced and no secret reaches the browser.
- `pkce_enabled: true` and `email_optional: true` are required; a gateway user
  may have no email.
- The admin API requires a non-empty `client_secret` even for a public client;
  send a placeholder such as `ignored-by-public-client`.
- The issuer's discovery document must list `none` in
  `token_endpoint_auth_methods_supported`, or creation and token exchange fail.
- Register the gateway OAuth app redirect URI as
  `https://<project-ref>.supabase.co/auth/v1/callback`.
- The gateway must be publicly reachable when the provider is created: Supabase
  fetches discovery then. A cloud project cannot use `http://localhost`.

```bash
curl -X POST "https://<project-ref>.supabase.co/auth/v1/admin/custom-providers" \
  -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" \
  -H "Content-Type: application/json" -d '{
    "provider_type": "oidc", "identifier": "custom:newapi-outfit", "issuer": "https://ai.example.com",
    "client_id": "nac_xxxxxxxx", "client_secret": "ignored-by-public-client",
    "scopes": ["openid","profile","email","api:read","api:write"],
    "pkce_enabled": true, "email_optional": true }'
```

Only for an explicitly requested rotation of this app's own provider, delete (`DELETE .../custom-providers/custom:newapi-outfit`, prefix included)
and recreate. Flipping the gateway app to public does not update Supabase.

The client passes the full identifier:
`supabase.auth.signInWithOAuth({ provider: 'custom:newapi-outfit', options: { redirectTo: `${APP_URL}/auth/callback` } })`.
Use `session.provider_token` / `provider_refresh_token` for gateway calls.
Supabase does not refresh a custom provider's token; refresh it through
`<gateway>/oauth/token` before expiry (see `../../SKILL.md`).

## 3. Row Level Security

Every table exposed through PostgREST is readable with the anon key until RLS is
enabled. RLS is mandatory.

```sql
create table outfit.user_outfits (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  client_id text not null,
  name text not null
);
create index idx_user_outfits_client on outfit.user_outfits(client_id);

-- app_config(id = 1, client_id) is provisioned out of band, writable only
-- by service_role. auth.identities is managed by Auth, not by app users.
create or replace function outfit.current_app_client_id()
returns text language sql stable
security definer set search_path = ''
as $$
  select coalesce((
    select case when count(*) = 1 then min(c.client_id) end
    from auth.identities i
    join outfit.app_config c on c.id = 1
    where i.user_id = auth.uid() and i.provider = 'custom:newapi-outfit'
      and i.identity_data->>'sub' ~ '^[1-9][0-9]*$'
      and pg_catalog.jsonb_typeof(i.identity_data->'aud') = 'array'
      and pg_catalog.jsonb_typeof(i.identity_data->'aud'->0) = 'string'
      and i.identity_data->'aud'->>0 = c.client_id
      and c.client_id <> ''
      and (select count(*) from auth.identities linked
           where linked.user_id = auth.uid() and linked.provider = 'custom:newapi-outfit') = 1
  ), '');
$$;
revoke execute on function outfit.current_app_client_id() from public, anon;
grant execute on function outfit.current_app_client_id() to authenticated, service_role;

alter table outfit.user_outfits enable row level security;
create policy "user_outfits own rows" on outfit.user_outfits for all
  using (user_id = auth.uid() and client_id = outfit.current_app_client_id())
  with check (user_id = auth.uid() and client_id = outfit.current_app_client_id());
```

- `enable row level security` on **every** table in `public`, including config
  and lookup tables.
- Policies compare `client_id` to `current_app_client_id()` and reject an empty
  result. This example is for one configured App per dedicated business schema. For shared projects,
  use a service-role-only identity-to-App mapping bound to the verified provider
  issuer/subject/audience, not a request-selected config row or mutable metadata.
- `app_config` and identity mappings must not be writable by `anon` or
  `authenticated`. Missing, malformed, mismatched, or ambiguous provider identities
  fail closed; never fall back to `user_metadata.aud` / `sub` or a global admin role.
- The helper is `security definer` with a fixed `search_path`; execute is revoked
  from `public`/`anon`.
- Never derive `client_id` from request input; take it from server state.
- Identity mapping columns (`gateway_user_id`) are written only by
  `service_role`. Expose such tables read-only:
  `revoke all on outfit.user_profiles from anon, authenticated; grant select ... to authenticated;`
- `service_role` bypasses RLS; never drive a service-role query from unverified
  browser input.

## 4. Edge Functions

```ts
// supabase/functions/user-sync/index.ts
const jwt = (req.headers.get('Authorization') ?? '').replace(/^Bearer /, '').trim()
if (!jwt) return new Response('unauthorized', { status: 401 })

const admin = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  { db: { schema: 'outfit' }, auth: { persistSession: false, autoRefreshToken: false } },
)
const { data, error } = await admin.auth.getUser(jwt)   // identity from the JWT
if (error || !data.user) return new Response('unauthorized', { status: 401 })

await admin.from('user_profiles').upsert({
  id: data.user.id,                                  // never body.user_id
  client_id: Deno.env.get('GATEWAY_CLIENT_ID')!,
})
```

- `SUPABASE_SERVICE_ROLE_KEY` lives only in the function runtime; never in
  `NEXT_PUBLIC_*`, client code, or logs.
- Derive the caller from the verified JWT; never trust `body.user_id`,
  `body.email`, or a role flag from the browser.
- When forwarding a browser token, verify its issuer and `sub` first.
- Secrets go through `supabase secrets set` and are read with `Deno.env.get`.
- Restrict CORS on mutating endpoints to the app origin, not `*`.

## 5. Storage (mandatory for all media)

Every binary asset the app produces or accepts — avatars, product images,
generated images, video, audio, PDFs, attachments, exports — MUST live in
**Supabase Storage**. There is no alternative media store in this standard.

```sql
insert into storage.buckets (id, name, public)
values ('app-media', 'app-media', false)
on conflict (id) do nothing;

create policy "app_media_read" on storage.objects
for select to authenticated
using (
  bucket_id = 'app-media'
  and outfit.current_app_client_id() <> ''
  and (storage.foldername(name))[1] = outfit.current_app_client_id()
  and (storage.foldername(name))[2] = auth.uid()::text
);

create policy "app_media_write" on storage.objects
for insert to authenticated
with check (
  bucket_id = 'app-media'
  and (storage.foldername(name))[1] = outfit.current_app_client_id()
  and (storage.foldername(name))[2] = auth.uid()::text
);
```

Rules:

- Path convention: `{client_id}/{user_id}/{uuid}.{ext}`. Store `bucket` and
  `path` in Postgres; never store signed URLs (they expire) or the bytes.
- Keep buckets private unless the asset is public. Read private
  objects through short-lived `createSignedUrl` links generated with the authenticated
  user's RLS client. If service_role is necessary, verify both App and owner before
  signing; never accept an arbitrary browser-supplied path. Shared catalog assets
  need a separate explicitly scoped policy, not a tenant-wide private-user read.
- RLS on `storage.objects` is the authorization point; a private bucket alone is
  not access control.
- Validate MIME type and size **server-side** before upload (an accepted file
  extension is not a guarantee), and strip or re-encode untrusted images.
- Uploads from a Server Action, Route Handler, or Edge Function use the user's
  session when possible and the privileged client only when the operation
  genuinely needs it.
- Delete or replace the object when its database row is deleted; do not leave
  orphans.
- Supabase Storage limits and egress still apply; upload directly with
  `supabase.storage.from(...).upload()` or a signed upload URL instead of
  proxying large files through your own server.

Never:

- base64 or binary blobs in Postgres (`bytea`, large `text`);
- writes to the Vercel/Next.js filesystem (`public/`, `/tmp`, `fs.writeFile` in a
  serverless function) for anything that must survive the request;
- third-party image hosts, object storage, or CDNs for user content;
- permanent public URLs for private assets.

## 6. `@supabase/ssr` with Next.js

```ts
// middleware.ts — refreshes cookies for Server Components
const supabase = createServerClient(URL, ANON_KEY, {
  db: { schema: 'outfit' },
  cookies: {
    getAll: () => request.cookies.getAll(),
    setAll: (items) => {
      items.forEach(({ name, value }) => request.cookies.set(name, value))
      items.forEach(({ name, value, options }) => response.cookies.set(name, value, options))
    },
  },
})
const { data } = await supabase.auth.getUser()   // verifies with the Auth server
if (!data.user && request.nextUrl.pathname.startsWith('/dashboard')) {
  return NextResponse.redirect(new URL('/login', request.url))
}
export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|css|js)$).*)'],
}
```

`createServerSupabase()` in `lib/supabase/server.ts` mirrors this with
`cookies()` from `next/headers`, wrapping `set` in `try/catch` because Server
Component renders cannot set cookies (middleware does the refresh).

- Browser uses `createBrowserClient`; server uses `createServerClient`; never parse cookies by hand.
- Implement `getAll`/`setAll`; the singular `get`/`set`/`remove` API is legacy.
- Authorize with `auth.getUser()`, which validates the JWT with the Auth server.
  `getSession()` only reads a cookie and is not an authorization check.
- Never wrap `service_role` in `createServerClient`; use a separate admin client
  in trusted server code and Edge Functions.

## 7. Anti-Patterns and Checklist

| Anti-pattern | Consequence | Do instead |
|--------------|-------------|------------|
| RLS off on one table | Anon key reads/writes everything | Enable RLS in the migration |
| `client_id` from the request | Cross-app data leak | Derive via the helper |
| Trusting `body.user_id` | Account takeover | Verify the JWT, use `user.id` |
| Issuer with slash or `localhost` | Creation / exchange fails | Exact public HTTPS origin |
| Service-role key in browser env | Full database compromise | Server / Edge Function only |
| Uploads as base64 / on local disk | Bloat, lost files, no access control | Supabase Storage private bucket |

- [ ] Schema changes are committed app-scoped migrations applied without changing shared migration history.
- [ ] Provider uses `custom:newapi-outfit`, an exact public HTTPS issuer, PKCE, and
      `email_optional: true`.
- [ ] Every table has RLS, `client_id`, and indexed policy columns.
- [ ] Edge Functions verify the JWT and ignore identity fields in the body.
- [ ] Service-role key never reaches a client bundle or log.
- [ ] Middleware refreshes sessions; protected routes call `getUser()`.
- [ ] Every media asset is in a Supabase Storage bucket; the database stores
      only `bucket` + `path`.
- [ ] Private buckets are read through short-lived signed URLs, and
      `storage.objects` policies enforce `client_id` and owner.
- [ ] Upload MIME type and size are validated server-side.

## Long-Running Work and Supabase Limits

Supabase request and function limits change the architecture of any job that
takes more than a few seconds.

| Surface | Limit | Consequence |
|---------|-------|-------------|
| PostgREST as `anon` | 3 s statement timeout | Guest reads must stay trivial |
| PostgREST as `authenticated` | 8 s statement timeout | No large synchronous aggregation in the browser |
| PostgREST as `service_role` | No statement timeout | Long SQL only from trusted server code |
| Edge Function wall clock | 150 s (Free) / 400 s (paid) | A function cannot outlive these bounds |
| Edge Function CPU time | 2 s | CPU-heavy loops fail even inside the wall clock |
| Edge Function idle before response | 150 s | No silent work while the client waits |

- A gateway AI stream longer than the function limit must be consumed by the
  client or a worker, not buffered inside an Edge Function.

| Work size | Pattern |
|-----------|---------|
| Seconds | Call the gateway or PostgREST directly from the browser; keep token refresh in the request path |
| Tens of seconds | Run an Edge Function under both the wall clock and CPU limits; stream or return a job id |
| Minutes+ | Insert a job row, return its id, run the work outside the request, and let the client poll or subscribe |

## Seeding the Asset Packs

`scripts/seed-assets.ts` uploads a local `pack.json` library to Storage and
upserts the metadata tables. It is idempotent per `(client_id, provider_id)`,
writes in batches of 100, counts and skips individual file problems, and aborts
on a missing pack directory or missing credentials.

```bash
# from the project root, with .env.local loaded
bun run scripts/seed-assets.ts --pack-root <dir> --client-id <oauth-app-id>
```

- Requires `SUPABASE_URL` (or `NEXT_PUBLIC_SUPABASE_URL`) plus
  `SUPABASE_SECRET_KEY`; the secret key never leaves the server.
- Expected layout: `<dir>/costume-library/pack.json` and
  `<dir>/pose-library/pack.json`, with image paths resolved relative to each
  library directory. `<dir>` may be absolute or relative, on any platform.
- Bucket `media-official`; object keys are
  `{client_id}/outfits-thumbs/<id>.<ext>`, `{client_id}/outfits/<id>.<ext>`,
  `{client_id}/poses-thumbs/<id>.<ext>`, and `{client_id}/poses/<id>.<ext>`.
  When a costume thumb is missing, the preview file is uploaded under the thumb
  key instead.
- Tables `outfits` and `poses`, conflict target `client_id,provider_id`. Rows
  carry `name_zh` / `name_en`, descriptions, keywords or tags, `category`, and
  the `bucket` + `thumb_path` + `preview_path` trio; poses also carry
  `pose_set`, `system`, and `angle`.
- `bootstrap.ps1 -PackRoot <dir>` and `bootstrap.sh --pack-root <dir>` run this
  step after the provider and admin checks.

### 人物上传 Route Handler 标准实现（Service Role）

- Endpoint: `POST /api/characters` （multipart/form-data；`DELETE ?id=...`；`PATCH ?id=...`）
- 文件校验（**必须服务端再次校验，前端校验只是 UX**）：size ≤ 8MB；MIME ∈ `image/jpeg, image/png, image/webp`。
- 用 `createAdminSupabase()`（service_role client）写 Storage bucket `outfit-media-user/{user_id}/{uuid}.{ext}`。Service role 绕过 RLS 写入；**绝对不要把 service_role key 吐给前端**。
- Upsert `outfit.characters (id, client_id, user_id, name, description, bucket, image_path)`。主键/冲突键 `id`；owner 约束靠 RLS（`auth.uid() = user_id`）。
- 删除前**先查 `user_id = auth.uid()`** 再删 Storage 对象与 DB 行，避免 service_role 下 RLS 失效越权。
- 推荐 uploader 组件：`src/components/CharacterUploader.tsx`（`'use client'`；drag-drop + click-to-upload + `XMLHttpRequest` 进度 + 预览；成功后 `router.refresh()`）。

## Shared Supabase projects (default)

Reuse the selected shared Supabase project; create one dedicated business schema per app (AI Outfit uses `outfit`). Set `db: { schema: 'outfit' }` on browser, SSR, service-role, proxy and seed clients. Keep `auth` and `storage` in their platform schemas. Keep RLS and App/user ownership predicates inside the app schema; schema separation alone is not authorization.

Prefix project-global bucket IDs and Storage policy names (`outfit-media-user`, `outfit_media_user_read`). Choose a distinct OIDC provider identifier per app (`custom:newapi-outfit`) and use the same identifier in login, trusted identity lookup, SQL and bootstrap. Never delete or replace another app's provider or overwrite the shared Auth site URL. Register only this app's callback in the existing redirect allowlist.

Expose the additional business schema through the Data API by preserving and extending the existing schema list. Grant authenticated users only required reads and helper RPCs; vault and mutation RPCs remain service-role-only. Keep definer search paths empty and authorization based on protected provider identities.

On a shared project with another application's migration history, do not use `db reset`, repair unrelated migration entries, or blindly run an isolated app's `db push`. Apply the reviewed app SQL using `supabase db query --remote=<ref> --file <app-migration.sql> --yes`; use app-scoped version tracking for future migrations. Verify the project ref before each write, run the script twice, check RLS/privileges, and run advisors. Preserve existing public data; moving legacy rows/objects requires an explicit data migration.
