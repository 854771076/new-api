# new-api application SDKs

new-api / QuantumNous. SDK version 1.0.1. 本文同时随安装包和网关发行。

SDK 遵循仓库的 AGPL-3.0 许可证，随包包含 LICENSE、NOTICE 和打包依赖的许可文本。

## 安装 / Installation

先读取 GET https://YOUR-GATEWAY/sdk/manifest.json，使用其中固定版本的 files.server.path、files.client.path 和 SHA-256 摘要。

    bun add https://YOUR-GATEWAY/sdk/releases/1.0.1/server-sdk.tgz
    bun add https://YOUR-GATEWAY/sdk/releases/1.0.1/client-sdk.tgz

也可以用 npm install。服务端支持 Node.js >=22、Bun >=1.3；客户端支持提供 Web Crypto、fetch、ReadableStream、AbortSignal.any 的现代浏览器。客户端包无 Node 内置模块。开发环境仅允许 HTTP loopback，生产环境必须 HTTPS。

无需打包器的浏览器入口：

    import { createBrowserClient } from '/sdk/releases/1.0.1/client/index.js';

跨站模块请使用网关绝对地址，并配置本站 CSP 的 script-src/connect-src；固定版本地址由后端提供模块加载 CORS。ESM 包和浏览器模块均包含所需运行代码，无外部运行时下载。服务端同时提供 ESM、CommonJS 和类型声明。

## 选择接入模式

有后端：注册 confidential OAuth App，密钥仅保存于后端，使用 BFF。纯前端：注册 public OAuth App，不配置任何 clientSecret，使用授权码 + PKCE。redirect_uri 必须精确注册。默认 scope 为 openid profile email api:read api:write，可按业务减少权限。

### 纯前端示例

    import { createBrowserClient } from '@new-api/client-sdk';
    const client = createBrowserClient({
      mode: 'public', baseUrl: 'https://YOUR-GATEWAY',
      clientId: 'nac_YOUR_CLIENT', redirectUri: location.origin + '/auth/callback',
    });
    client.subscribe(state => console.log(state)); // 仅状态，不记录 Token
    // 登录按钮：location.assign(await client.login());
    if (location.pathname === '/auth/callback') await client.handleCallback();
    const user = await client.api.userinfo();
    const models = await client.api.models();
    const price = await client.api.pricing();
    for await (const event of client.api.chatStream({ model: 'YOUR_MODEL', messages: [{ role: 'user', content: 'Hello' }] })) {
      if (event.data !== '[DONE]') console.log(event.data);
    }
    // 退出按钮：await client.logout();

Token 只保存在当前实例内存中；sessionStorage 仅保存 5 分钟有效的一次性授权事务。页面重载后重新授权，各标签页独立授权，禁止自行把同一 refresh token 复制到多个实例。回调会消费事务并清理地址栏中的 code/state。账号切换会停止旧实例的请求；页面卸载时调用 dispose() 清理。

### 服务端直接调用

    import { createServerClient } from '@new-api/server-sdk';
    const api = createServerClient({
      baseUrl: process.env.GATEWAY_URL,
      accessToken: process.env.GATEWAY_API_TOKEN,
    });
    const response = await api.chat({ model: 'YOUR_MODEL', messages: [{ role: 'user', content: 'Hello' }] });

accessToken 可以是字符串或异步函数。API Token 用于生成接口；OAuth 用户 Token 可用于生成及 /oauth/* App 业务接口。PAT、管理员凭证、浏览器控制台登录态不属于该 SDK 的默认接入范围。每个用户请求必须使用自己的会话和 Token，禁止全局可变 Token。

### BFF 示例

    import { createBFF } from '@new-api/server-sdk';
    const bff = createBFF({
      baseUrl: process.env.GATEWAY_URL,
      clientId: process.env.GATEWAY_CLIENT_ID,
      clientSecret: process.env.GATEWAY_CLIENT_SECRET,
      redirectUri: 'https://YOUR-APP/newapi/callback',
      appOrigin: 'https://YOUR-APP',
      store: sessionStore,
      nativePrefixes: ['/kling/'],
    });
    // 在应用路由中将 /newapi/* 交给 bff.handle(Request)。
    // Bun 示例：Bun.serve({ fetch: request => bff.handle(request) });

sessionStore 必须实现 get、set(key,value,ttlSeconds)、delete、withLock(key,work)。set 必须持久化完整轮换结果，withLock 必须覆盖所有 BFF 实例并等待 work 完成，锁失效策略不得允许并发刷新。存储需访问控制、静态加密与 TTL。禁止生产环境使用进程内 Map 冒充多实例存储。完整接口随包提供类型声明；sdk/examples/bff.ts 提供单实例本地开发样例。

    const client = createBrowserClient({ mode: 'bff', bffUrl: '/newapi' });
    // 登录按钮：location.assign(await client.login());
    await client.restoreSession();
    const user = await client.api.userinfo();
    await client.logout();

BFF 合同：POST /login 返回授权 URL；GET /callback 消费绑定 Cookie 的授权事务并轮换会话；GET /session 返回用户、会话有效期及 CSRF Token（不返回 OAuth Token）；POST /logout 校验 Origin 与 CSRF；/proxy/* 仅代理允许的网关路径。Cookie 为 HttpOnly、SameSite=Lax，HTTPS 下使用 Secure 和 __Host- 前缀，登录绑定有效 5 分钟，会话最长 8 小时。

全部代理请求（包括 GET/HEAD）都要求 CSRF Token，客户端 SDK 自动携带，防止原生插件通过 GET 提交任务时被跨站导航触发。下载应使用 SDK 读取 Response，不直接导航到 BFF 代理地址。

回调路径允许配置，但必须交给 bff.handle。反向代理必须保留配置的公共 origin；应用页面与 BFF 保持同源。BFF 只转发声明的请求/响应头，不转发浏览器 Cookie、clientSecret 或任意目标地址。自定义插件原生入口需要显式加入 nativePrefixes。

BFF 默认转发 anthropic-version、anthropic-beta、x-dashscope-sse 及内容协商、条件请求、Range 请求头。新增插件需要额外协议头时，在服务端配置 forwardHeaders，例如 forwardHeaders: ['X-Plugin-Mode']，客户端通过请求 options.headers 设置值；未声明的头仍被过滤。凭证、Cookie、Host、Origin、转发身份及连接控制头禁止加入该配置。

## API 参考与生成方式

两个包共享 GatewayAPI：

- userinfo()：身份、平台额度 quota、App 额度 app_quota、用量和当前 subscription。字段按已授予 scope 返回，额度不是货币。
- models()/model(id)、pricing()、capabilities()：模型、价格和当前实例插件能力。
- plans()/products()/paymentMethods()：本 App 可购买的套餐、商品、支付方式。
- topup(body)/purchasePlan(body)/purchaseProduct(body)：调用既有 checkout；不自行记账。
- order(kind,id)：kind 为 topup/subscription/product，读取当前用户、当前 App 的支付状态。仅后端确认的 success 才代表完成；pending、浏览器回跳和签名 URL 都不是支付证明。不能查询其他用户/App 的订单。
- logs(page,pageSize)：当前用户且当前 App 的脱敏日志；不含提示词、响应内容或渠道凭证。
- chat()/chatStream()、response()/responseStream()：标准聊天和 Responses。Responses 后台模式传 background:true。
- embeddings()/rerank()：向量及重排。
- image()/editImage()：生成、编辑；编辑支持 FormData，自动生成 multipart boundary。
- video()/remixVideo()、videoContent()：视频提交、remix 和内容获取。
- transcribe()/translateAudio()/speech()：音频，返回 Response，可按响应格式读取 JSON、文本、二进制或流。
- transcriptionTask()：异步转写。
- submitTask(pluginKey,body)/task(id)/artifacts(id)/artifact(id,key)：通用插件任务与产物。
- retrieve(reference)/wait(reference,options)：恢复并查询 task/response/video/transcription；native 引用需提供 path，原生状态不标准时自行解析查询结果。
- json(path,options)/request(path,options)/stream(path,options)：厂商扩展入口，支持 Claude messages、Gemini、Midjourney、语音克隆/设计/音乐等网关已实现接口；参数、状态码和字段沿用各协议。request 返回 Response，stream 返回 SSE 事件。

    const result = await client.api.response({ model: 'YOUR_MODEL', input: 'Hello', background: true });
    const reference = { kind: 'response', id: result.id };
    // 可以只保存 reference，重载后登录再查询。任务 ID 不是访问凭证。
    const completed = await client.api.wait(reference, { timeoutMs: 600000 });
    const upload = new FormData(); upload.append('model', 'YOUR_ASR_MODEL'); upload.append('file', audioFile);
    const job = await client.api.transcriptionTask(upload);
    const transcript = await client.api.wait({ kind: 'transcription', id: job.id });

wait 只轮询读取接口，不重提任务。默认间隔 2 秒、最长 10 分钟，可传 signal 和 onProgress。取消请求、页面关闭、网络中断或等待超时都不表示网关任务已取消，也不保证退款。通用任务取消不在当前后端合同中。图片接口可能同步等待异步供应商完成；部分立即完成结果不保留，直接消费提交响应，不要假定可以再次查询。

下载优先调用 artifact()/videoContent()，按需传 Range/If-Range 等。artifacts() 中的签名地址是短期访问凭证，不记录日志；签名过期后重新获取列表。SDK 不把网关 Token 发往结果中的第三方 URL；第三方链接由应用单独获取，禁止附带 Authorization。

## 新增插件与能力同步

GET /v1/capabilities 每次读取当前生效的路由 generation。仅返回调用者可见模型及相关插件的 key/version、模式和固定插件前缀路由，不返回源码、频道、供应商密钥。安装/启用/停用/升级/回滚后重新 capabilities() 即可刷新，不需要重新安装 SDK。目录描述路由合同，不保证请求时有可用额度、渠道或供应商容量。网关仍是模型权限、数量验证与计费的最终权威。

新插件沿用既有合同：使用旧 SDK 的通用入口即可调用。新原生参数保持原值，不从 usageSchema 生成请求类型。当前插件合同没有完整请求/响应 Schema，因此专用强类型和参数文档不能自动生成；新协议或不兼容事件语义需要升级 SDK。插件代码只在网关运行。

## WebSocket

服务端导出 openWebSocket(config,path,connect)，connect 使用应用已有的 WebSocket 实现并设置提供的 Authorization 握手头。path 仅允许 /v1/realtime 或 /v1/responses，可带协议查询参数。

浏览器使用 BFF 模式 client.connect('/v1/realtime?model=YOUR_MODEL')。应用服务器的升级处理器调用 bff.webSocketTarget(request)，该方法验证 Origin、会话和允许的路径，返回上游 URL 和握手头；应用用自身 WebSocket 库桥接两端并处理关闭/背压，不把返回的头发给浏览器。普通 bff.handle 不接管框架的 socket upgrade。

客户端退出时会关闭本实例创建的连接。宿主服务器还需在会话撤销或到期时关闭该会话的已升级连接；HTTP Cookie 失效不会自动中断已经建立的 WebSocket。

纯前端模式的 WebSocket 明确返回 unsupported，不把 Token 放入查询字符串。SDK 不自动重连实时会话，不重放生成事件。

## 错误、刷新和重试

NewAPIError 提供 code/message/status/requestId/retryAfter。网络、超时、停止、鉴权、权限、限流、任务失败和协议错误分别报告；不记录 Authorization、Token 或请求体。所有请求不自动重试，尤其生成/购买/充值。刷新在请求前进行；刷新失败或上游 401 要求重新登录，不自动重放原请求。轮换响应丢失时旧 refresh token 不能安全重用，重新登录。

公共客户端 logout() 立即清空本地登录态；若刷新已经发出，会等待轮换结果并撤销最新 refresh token，期间不发送等待中的业务请求。刷新或撤销失败时 logout() 拒绝，不能视为网关撤销已确认；轮换响应丢失时无法从客户端确定新凭证。现有 access token 仍遵循网关自身的到期与失效规则。

## 发布与升级

构建：cd sdk，bun install --frozen-lockfile，bun run build，bun test。构建同时检查类型、打包服务端 ESM/CommonJS、客户端 ESM、类型声明和安装文档，生成 manifest 摘要。SDK 产物随后端编译嵌入，独立于控制台资源和 FRONTEND_BASE_URL。开发 checkout 未构建 SDK 时，manifest 明确返回 503，安装文档仍可读取。

SDK 修改必须提升两个包的对应版本再发行，禁止覆盖已发布的固定版本 URL。manifest 重新验证缓存；固定版本资源长期缓存。SDK 版本、插件版本和路由 generation 相互独立。旧 @new-api/oauth-client 包仍保留原接口，但只有底层 OAuth 能力；新应用使用上述两个包。

全新 checkout 只生成当前版本。若应用直接从网关导入浏览器模块，升级后端前须将已发布的历史 sdk/assets/releases 目录恢复到构建目录，或将历史资源保存在独立静态站点；否则旧版本地址会返回 404。使用安装包并随应用打包的接入不依赖运行时下载该模块。

不支持：网关占位的 Files/Fine-tuning/图片 variations 等接口；原生移动端；管理控制台账户操作；未声明协议的自动适配。SDK 不代表网关新增这些能力。

## 验收与认证参考

主验收：从托管地址安装真实产物，分别跑通 BFF/公共客户端的登录 → 模型/价格/App 账户 → 同步及流式生成 → 异步查询与产物 → 刷新 → checkout/订单状态 → 日志 → 退出。

认证实施参考 OWASP ASVS 5.0.0，以及 Authentication、Session Management、OAuth2、CSRF Prevention Cheat Sheets。验证 PKCE、state、nonce、签名/发行者/受众/过期、一次性回调、会话轮换、Origin/CSRF、刷新并发、账号切换和退出失效；测试与未验证项见变更交付说明。本文不声称整个宿主应用通过 ASVS 认证。

- https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html
- https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html
- https://cheatsheetseries.owasp.org/cheatsheets/OAuth2_Cheat_Sheet.html
- https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html
- https://github.com/OWASP/ASVS/tree/v5.0.0
