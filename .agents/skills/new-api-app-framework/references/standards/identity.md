# Identity Standard (Supabase Proxy First; new-api OAuth / OIDC Optional)

Start with `sdk.md`: gateway-hosted SDK transport is the default in both integration modes. Choose native Supabase login with a backend proxy by default; retain OAuth for existing integrations or explicit delegated sign-in requirements.

## Native-login proxy integration

An app may also use **Supabase-native login with a server-side per-user API-key proxy**. Use the hosted server SDK for transport; the host still owns user mapping and key lifecycle. This is distinct from an OAuth BFF: the app authenticates the user itself, keeps that user's `sk-...` key on the backend, and uses a scoped admin `nap_...` PAT only for management and supported specified-user payments. No new-api OAuth redirect, provider token, PKCE callback, or `custom:newapi` provider is required for this target architecture.

Verify the deployed contracts before integration. Select proxy mode explicitly when using native app login; SDK transport is the default in both modes. Provision through `POST /api/app-proxy/users`; create a personal App key through `/api/app-proxy/users/:user_id/keys`. These require an admin PAT with the endpoint's scope. Ordinary `/api/user/` and `/api/token/` are not substitutes. Use normalized wallets and exact order reads described in `api-contract.md`; reject missing capabilities instead of silently using OAuth. Existing released gateways may not yet have these endpoints.

Proxy-mode ownership and configuration:

- Validate the Supabase session and resolve a protected project/native-user/App/proxy-source mapping to a dedicated gateway user. Reuse only trusted same-source mappings; preserve existing OAuth mappings for OAuth. Dual mode does not link users or share gateway user IDs/assets, even for the same email or Supabase UUID. Reject ambiguous automatically linked identities or isolate their identity domains before provisioning; browser input cannot choose the source. Proxy-created gateway accounts must not provide a user-accessible native/OAuth login path.
- A managed App key is intended to bind `user_id + app_id` at creation. The App backend supplies its configured App ID; browser input cannot choose another user's key or funding pool. Keep secrets in a server-only store, not user-readable profile data or JWT metadata.
- The agreed mode design uses separate `api_key_enabled` and `oauth_enabled` switches. New App creation should recommend proxy-only; preserve existing OAuth apps on migration. This branch exposes those fields in the existing admin `/api/oauth-apps/` create/read/update contract; deployed older instances may not. Configuration does not provision proxy accounts or keys.
- OAuth-specific fields appear and become required only when OAuth is enabled. Keep common identity, credits, payment and marketplace settings available in either mode. Turning OAuth off preserves saved configuration and assets, and does not disable an independently enabled key mode.
- Product requirement: when OAuth is off, the App is also hidden from the top/wallet App selector. Administration must retain a separate authorized all-App/mode filter for key-only products and their assets; marketplace visibility is a separate switch.
- Verify that the managed key, top-up/one-time-product orders and balance settlement use the same proxy user and App. Proxy mode does not support subscription reads, purchases, grants or funding, including on dual-mode Apps; OAuth users retain their own subscriptions. Administrative PAT authority is not automatically restricted to an App by an `app_id` parameter.

A natural person using multiple Apps has a separate proxy gateway user ID per App. The proxy account has immutable App ownership: never create another App's key for that account or reuse it across Apps. Existing OAuth/platform account behavior is unchanged.

Controlled proxy provisioning validates admin user-create/read permissions, a fixed App and a trusted issuer/project plus verified native subject. Atomically persist the account, protected proxy origin/App ownership and a unique canonical external-identity binding; return stable `user_id`, `source`, `app_id` without passwords/keys. Concurrent calls and retries for the same identity tuple return the same ID; another App gets another ID. Reject conflicting ownership/parameters and never reactivate disabled accounts through retry. Recovery lookup requires the same authorization. Save the Supabase mapping after gateway success; a lost response or failed mapping write resumes by stable external identity, independent of a short-lived idempotency key. Initialize keys separately and recoverably. Use `POST /api/app-proxy/users` on this branch; preserve ordinary `CreateUser` behavior.

## Optional OAuth integration

For OAuth integrations, new-api is the identity provider; the app never handles new-api passwords. Start with `sdk.md`: gateway-hosted SDKs are the default, and the SDK or an existing Supabase provider owns the authorization code + PKCE flow. Do not use the legacy `@new-api/oauth-client` for new applications or recreate callback validation manually.

## 1. Register the OAuth application

Use `newapi-cli oauth-app list/get/create/update`. Use a confidential client for a new SDK BFF, or a public client for a pure browser SDK or the existing Supabase provider integration. Keep secrets on the server. Register exact callback and post-logout URIs and request the smallest required scope set (`openid profile email api:read`, adding `api:write` for generation or purchases).

```sh
newapi-cli oauth-app list
newapi-cli oauth-app create --name "My App" --redirect-uris https://app.example.com/newapi/callback --scopes openid,profile,email,api:read,api:write
# Pure browser or existing Supabase public-provider mode: add --public-client.
# Supabase callback: https://<project-ref>.supabase.co/auth/v1/callback
```

When reusing an App, verify its status, client mode, client_id, issuer, scopes and project binding. Append callbacks without dropping existing URIs. Existing bootstrap scripts specifically configure a Supabase public provider; do not run them for an SDK confidential BFF.

## 2. SDK BFF and public browser modes

Follow the complete examples and SessionStore requirements in `sdk.md`, then read the hosted SDK guide for the installed version. `createBFF` owns login, callback, shared-session refresh and revocation; `createBrowserClient({mode:'bff'})` calls the same-origin BFF. A pure browser uses `createBrowserClient({mode:'public', ...})`, with no clientSecret and memory-only tokens. Each callback is consumed once. SDK login URLs and callbacks remain bound by state, PKCE, nonce, issuer and audience validation.

Do not share one user's mutable token across requests. For integrations that already authenticate users, use server SDK `createServerClient` with a request-bound token resolver instead of starting another login flow.

## 3. Existing Supabase custom provider

Supabase owns OIDC login, the Supabase JWT and database/Storage RLS. The app's successful server callback exchanges the Supabase code exactly once, verifies the protected provider identity, stores the gateway pair encrypted in a server-side vault, and strips provider tokens from the Supabase cookie session. Browser components call the app's business routes. Server SDK calls read the current verified vault; they never trust a client-supplied token or fall back to stale `provider_token` cookies.

Supabase does not rotate its provider refresh token. Retain the vault's database lease/CAS, encrypted storage, tenant/session identity validation and logout serialization. Refresh gateway credentials with the SDK HTTP transport before expiry; persist the complete rotated pair atomically. Ambiguous refresh/save failures end the local session; never retry the old refresh token. A 401 requires reauthentication without replaying the original request. Supabase logout alone does not revoke gateway credentials.

The independent AI Outfit project demonstrates this adapter without adding a second OAuth login. Locate it through `sdk.md`; the skill does not ship application source or migrations.

### Supabase custom provider setup

Create the provider through the Supabase **Auth admin API** (Dashboard:
Auth → Sign In / Providers → Custom Providers). Two rules are easy to get
wrong:

- the identifier **must** start with `custom:` — use `custom:newapi-outfit`;
- the gateway app should be a **public client**: Supabase's admin API still
  requires a non-empty `client_secret` field, so send a throwaway placeholder
  (for example `ignored-by-public-client`). new-api ignores the secret for public
  clients and validates PKCE instead. The placeholder is never used as a real
  credential, and the browser refresh call sends no secret at all.

```bash
curl -X POST "https://<project>.supabase.co/auth/v1/admin/custom-providers" \
  -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "provider_type": "oidc",
    "identifier": "custom:newapi-outfit",
    "name": "new-api",
    "issuer": "https://your-gateway.com",
    "client_id": "nac_xxxxxxxx",
    "client_secret": "ignored-by-public-client",
    "scopes": ["openid", "profile", "email", "api:read", "api:write"],
    "pkce_enabled": true,
    "email_optional": true
  }'

# 列出所有已配置 custom providers（端点是 custom-providers 复数，不是 providers），先过滤再决定创建还是跳过
curl -s "https://<project>.supabase.co/auth/v1/admin/custom-providers" \
  -H "apikey: $SUPABASE_SECRET_KEY" -H "Authorization: Bearer $SUPABASE_SECRET_KEY"

# 幂等安全的检查：如果 GET 返回的 providers 数组里 identifier="custom:newapi-outfit"
# 且 issuer/client_id/scopes 匹配、pkce_enabled=true、email_optional=true，就跳过 POST。
# If an existing provider differs, stop and resolve the app binding; never delete a shared provider automatically.
```

- **Gateway 必须先可达再创建**：Auth service 在 provider 创建时立即拉 issuer 的 `.well-known/openid-configuration`，gateway HTTPS 不可达会导致 provider 创建失败（或 discovery_document 为空，后续登录 500）。
- `supabase db query --remote=<ref> --file <app-schema.sql> --yes` 之前先成功执行 `supabase link --project-ref <ref>`；link 失败必须中止。用 `supabase projects api-keys --remote=<ref> --reveal` 拿 anon + service_role，捕获输出不打印密钥；保留已有 `.env.local` 的加密 key 和部署绑定。
- **Supabase site_url / additional_redirect_urls** 的配置方式见 `local-acceptance.md`（`http://localhost:*` 默认允许；非 localhost 域名必须显式加入）。

- The Auth service fetches the issuer's discovery document when the provider is created, so the gateway must already be publicly reachable over HTTPS and `ServerAddress` must equal the issuer. `discovery` must list `none` in `token_endpoint_auth_methods_supported` (public client).
- `supabase config`/`config push` cannot declare custom OIDC providers, and the Management API has no provider CRUD. Do not hand-insert into `auth.custom_oauth_providers` with a bare identifier — Auth looks up `custom:<identifier>` and keeps returning `custom provider ... not found`.
- `email_optional: true` is required when the gateway user has no email. The new-api OAuth app registers `https://<project>.supabase.co/auth/v1/callback`.
- Only during an explicitly requested rotation of this app's own provider, delete the old provider first (`DELETE /auth/v1/admin/custom-providers/custom:newapi-outfit`, identifier with the `custom:` prefix) and create it again; editing the new-api OAuth app from confidential to public does not update Supabase on its own.

**Map identities**: bind the configured App and issuer to exactly one protected `auth.identities` record. Never authorize from editable `user_metadata`. Follow `supabase.md`; do not assume a user-sync function exists in every app.

**RLS**: every business table must have `client_id text not null` and use
`current_app_client_id()` (security definer function) to isolate rows by
OAuth app. Use the independent AI Outfit project's migrations (see `sdk.md`).


### `sub` vs `auth.users.id` 映射

`newapi-cli api GET /api/user/self` 的正整数 `id` = OAuth `sub`；可信来源是
Auth 管理的 `auth.identities.identity_data`，不是用户可编辑的
`raw_user_meta_data`。`auth.users.id`（UUID）才是 `app_admins.user_id`。
`INITIAL_ADMIN_SUB` 保留网关数字 subject，不要改成 UUID。
bootstrap.ps1 / bootstrap.sh 校验当前 App、项目与 provider 配置后自动映射。
手动解析时，先校验 `<newapi_user_id>` 为正整数字符串，并使用受信任配置中的
`<client_id>`；查询必须恰好返回一行（不能用 `LIMIT 1` 隐藏歧义）：

```sql
SELECT u.id::text
FROM auth.identities i JOIN auth.users u ON u.id = i.user_id
WHERE i.provider = 'custom:newapi-outfit'
  AND i.identity_data->>'sub' = '<newapi_user_id>'
  AND i.identity_data->>'sub' ~ '^[1-9][0-9]*$'
  AND pg_catalog.jsonb_typeof(i.identity_data->'aud') = 'array'
  AND pg_catalog.jsonb_typeof(i.identity_data->'aud'->0) = 'string'
  AND i.identity_data->'aud'->>0 = '<client_id>'
  AND (SELECT count(*) FROM auth.identities linked
       WHERE linked.user_id = u.id AND linked.provider = 'custom:newapi-outfit') = 1;
```

用 `supabase db query --remote=<20-char-project-ref> --read-only "<sql>"`。
授权插入时必须再次验证唯一身份，使用 `app_admins(client_id,user_id)` 复合唯一键；
完整事务示例见 `admin-dashboard.md` §3.1。

The first-owner grant itself is described in `admin-dashboard.md` (section 3.1).


## 4. Logout

For SDK-owned sessions use `await client.logout()` and handle rejection: local signout does not prove that upstream revocation succeeded. With an existing Supabase vault, serialize logout with any rotation, revoke the current gateway refresh token using the server SDK transport, remove the vault, and sign out the Supabase session. Keep CSRF protection on the application's logout route. Do not write OAuth tokens to browser storage or user metadata, log them, or treat a failed revocation as confirmed success.

### OAuth access token 能调的外部端点（除了 /v1/models）

new-api 暴露以下 `/oauth/...` 端点供 OAuth access token 直接调用，避免外部 app 去碰 dashboard PAT 或走 `/api/user/self`。套餐、商品、充值按 token 的 `client_id` 限定到单个 App；`/oauth/logs` 仅返回 token 用户在当前 App 下的脱敏日志。

| Endpoint | Scope | Request | Response |
|----------|-------|---------|----------|
| `GET /oauth/userinfo` | `openid`(必须) + `api:read`(可选) | Authorization: Bearer <token> | `sub`；授予 `profile` 时附 `username, name`，授予 `email` 时附 `email`；带 `api:read` 时再附加 `quota, used_quota, request_count, group, app_quota, app_used_quota` |
| `GET /oauth/subscription/plans` | `api:read` | — | `{ "plans": [ { "plan": { ... } } ] }`，仅本 App 的已启用套餐 |
| `POST /oauth/subscription/checkout` | `api:write` | `{ "plan_id": 1, "payment_method": "balance" }` | 余额支付 `{ "status": "success", "payment_method": "balance" }`；在线支付 `{ "status": "pending", ...跳转字段 }` |
| `GET /oauth/products` | `api:read` | — | `{ "products": [ { id, name, description, price_amount, currency, quota_amount, max_purchase_per_user } ] }` |
| `POST /oauth/products/checkout` | `api:write` | `{ "product_id": 1, "payment_method": "balance" }` | 余额支付 `{ "status": "success", "order_id": "...", "quota_amount": ... }`；waffo_pancake 返回 `checkout_url` |
| `POST /oauth/topup/checkout` | `api:write` | `{ "amount": 10, "payment_method": "balance" }` | 余额支付 `{ "status": "success", "payment_method": "balance", "quota": ... }`；在线支付 `{ "status": "pending", "checkout_url": "...", "order_id": "...", "expires_at": "..." }` |
| `GET /oauth/logs` | `api:read` | query `page=1&page_size=20`；默认 1/20，page 最大 10000、page_size 上限 100；无效/非正值使用默认值；`order` 不支持 | `{ total, page, page_size, items: [ { id, created_at, username, token_name, model_name, quota, prompt_tokens, completion_tokens, use_time, channel_name, group, request_id } ] }`；token 用户在当前 App 下的日志；不含 `content`、`other`、`ip`、`user_id`、`token_id`、`channel_id`、`type`、`is_stream`、`upstream_request_id` |

- `POST /oauth/topup/checkout` 的 `balance` 是**从用户平台余额划转到该 App 额度池**，不是免费发放；余额不足返回 `400 checkout_failed`。在线充值当前支持 `waffo_pancake`（也是省略 `payment_method` 时的默认值），套餐还支持 `epay` / `stripe` / `creem`。
- `GET /oauth/userinfo` 的 `quota` 是平台钱包，`app_quota` 是 token 所属 App 的额度池；OAuth relay 的预扣/结算/退款只作用于 App 额度池。平台 `quota` 语义不变。
- App access token 可直接调用异步任务与 Midjourney 接口；预扣、完成后的差额结算与失败退款都走该 App 的额度池，App 钱包 `used_quota` 与平台统计同步累加。任务按 `app_id` 隔离：App token 只能查询、remix、取消本 App 创建的任务，Midjourney 的 fetch/action 接口同样只命中本 App 的任务。
- 所有端点只认 OAuth access token；不接受 PAT。
- 后端不创建数据库迁移；TopUp 记录沿用 dashboard 侧同一 schema（App 充值记录带 `app_id`）。
- bootstrap.sh/.ps1 只复用当前已启用的 public OAuth app，不创建或修改 OAuth app；缺少 `openid profile email api:read api:write` 时中止。Supabase provider 同步这些 scopes。外部 app 登录授权后即可拿到额度、购买 App 套餐/商品、发起充值、查看当前用户在当前 App 下的脱敏日志。
