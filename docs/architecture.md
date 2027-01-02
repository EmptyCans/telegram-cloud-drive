# 技术文档

## 整体架构

Telegram Cloud Drive 采用 **「云端受限网关 + 本地全速客户端」双端协同架构**：

```mermaid
flowchart LR
  subgraph Cloud["云端 · Cloudflare Workers"]
    WebBrowser["浏览器 / 访客 / 图床外链"] --> Worker["Cloudflare Worker"]
    Worker --> Assets["Workers Static Assets"]
    Worker --> D1["D1 · 目录索引 / 分享 / 凭证 / sync_seq"]
    Worker --> KV["KV · 站点设置"]
    Worker --> BotA["Telegram Bot API · Bot A (<=20 MiB)"]
  end

  subgraph Local["本地 · Go 客户端 (tcd-desktop / tcd-client)"]
    DesktopUI["Wails v3 WebView2 桌面窗口\n(私有回环 127.0.0.1:0)"] --> Engine["Local WebUI & Runtime Manager"]
    ExtTools["外部浏览器 / WebDAV / PotPlayer / Rclone\n(127.0.0.1:8788 可选开关)"] --> Engine
    Engine --> SQLite["SQLite 本地镜像\n(entries / sync_state / tg_peers / kv_cache)"]
    Engine --> DiskLRU["本地磁盘 LRU 缓存\n(thumbs 64 MiB + media 可配)"]
    Engine --> BotB["MTProto 直连 · Bot B (<=2 GiB)"]
    Engine <-->|"GET /api/sync · POST /api/entries/register\n管理 API 代理 (共用代理可选)"| Worker
  end

  BotA <--> Channel[("Telegram 存储频道")]
  BotB <--> Channel
```

前端采用原生 HTML、CSS 与 JavaScript ES Modules，无 React/Vue 等运行时框架，云端管理端与本地桌面端共用同一套 `web/public/` 页面资源；仅离线文档与工作簿渲染器（`web/bundle-src/`）通过 `esbuild` 打包输出至 `web/public/renderers/`。`wrangler.jsonc` 将 `/api/*`、`/s/*`、`/i/*`、`/f/*` 及 `/dav`、`/dav/*` 优先路由给 Worker，其余静态资源直接由 Workers Static Assets 分发。

> 云端网页与本地客户端的逐项能力差异、技术成因及可抹平边界，见根目录 [README.md · 云端网页 vs 本地客户端功能差异](../README.md#云端网页-vs-本地客户端功能差异)。

### 仓库模块划分

| 路径 | 职责 |
| --- | --- |
| `server/migrations/` | 云端 D1 标准 SQL 迁移目录（幂等基线 `0001_baseline_schema.sql` 及后续增量迁移） |
| `server/src/worker.js` | 云端鉴权、空库自愈兜底、文件/目录/分享/图床/凭证路由、`/api/sync` 与 `/api/entries/register` 同步协议、Bot A 代理 |
| `server/src/webdav.js` | 云端 `/dav` WebDAV 协议实现（Basic / Bearer 鉴权、`PROPFIND` / `GET` / `PUT` / `MKCOL` / `MOVE` / `COPY` / `DELETE` / `LOCK` / `UNLOCK`） |
| `server/test/` | 云端控制面、同步协议、媒体元数据与 WebDAV 集成测试 |
| `web/bundle-src/` | 离线文档与工作簿预览渲染器源码（Marked、DOMPurify、docx-preview、read-excel-file、JSZip），由 `npm run build:preview` 打包 |
| `web/public/index.html`、`web/public/js/pages/home.js` | 公开分享首页 |
| `web/public/admin.html`、`web/public/js/pages/app.js`、`web/public/js/admin/*.js` | 统一管理控制台（兼容云端管理端与本地客户端模式；按 `admin-context` / `entries` / `transfer-queue` / `links` / `tokens` / `local-settings` / `deep-link` 领域模块化组织） |
| `web/public/inbox.html`、`web/public/js/pages/inbox.js` | 公开目录浏览、目录树与访客上传收件箱 |
| `web/public/html-preview.html`、`web/public/js/pages/html-preview.js`、`web/public/js/media/*.js` | 独立与嵌入式多格式在线预览、播放列表、歌词字幕轨道及本地流媒体直连播放 |
| `web/public/js/core/*.js` | 中/英/韩/日四语本地化、诊断控制台、上传组件、图床外链与通用弹窗/吐司/自定义右键菜单 |
| `client/cmd/tcd-desktop/` | Wails v3 + WebView2 原生 Windows 桌面端入口（系统托盘、单实例、刷新快捷键、禁原生右键菜单、日志轮转） |
| `client/cmd/tcd-client/` | 无界面本地守护进程与命令行工具（`serve` / `sync` / `ls` / `mkdir` / `status` / `bind-channel` / `upload` / `download` / `rm`） |
| `client/internal/config/` | `config.toml` 便携/AppData 自动发现、校验、热重载克隆与原子持久化 |
| `client/internal/runtime/` | 统一生命周期管理器：私有回环通道、可热启停外部监听端口、MTProto/云端代理热重载与状态推送 |
| `client/internal/store/` | 纯 Go SQLite（`modernc.org/sqlite`，WAL 模式）本地镜像、同步游标、频道凭证与 KV 缓存 |
| `client/internal/cloud/` | 复用 HTTP/2 连接池与共享代理的云端 Worker API 客户端 |
| `client/internal/syncer/` | 云端 `GET /api/sync` 增量拉取与全量重建引擎 |
| `client/internal/tg/` | 基于 `gotd/td` 的 MTProto Bot B 客户端、自动代理检测、频道 `access_hash` 捕获、批量消息预取、原生缩略图拉取与 4 分片流水线预读流 |
| `client/internal/cache/` | 线程安全磁盘 LRU 缓存与纯 Go JPEG 缩略图缩放器 |
| `client/internal/sysopen/` | Windows 默认关联播放器检测（`AssocQueryStringW`）、自定义播放器命令解析与 `ShellExecuteW` 系统应用拉起 |
| `client/internal/dav/` | 本地 `/dav/` WebDAV 服务（≤2 GiB 流式读写与 Range 拖动） |
| `client/internal/webui/` | 兼容云端 API 的本地服务端、本地配置管理 API、媒体预览缓存管线与流媒体分发 |

## 数据模型

### 云端 Cloudflare D1 & KV

D1 的 `entries` 表保存全部文件与目录元数据，根级项目的 `parent_id` 为 `NULL`：

| 字段 | 用途 |
| --- | --- |
| `id`、`parent_id`、`kind` | UUID 标识、父目录 ID、`folder` 或 `file` |
| `name`、`mime`、`size`、`tags` | 名称、媒体类型、字节大小及 JSON 标签数组 |
| `telegram_file_id`、`telegram_message_id`、`telegram_chat_id` | Bot API 下载标识与定位 Telegram 频道原消息 |
| `share_code`、`share_expires_at` | 12 位公开分享短码及到期时间（永久分享为 `NULL`） |
| `image_host`、`image_code` | 目录图床权限标记（`0`/`1`）及 12 位图片直链短码 |
| `referer_allowlist` | 目录可选 Referer 白名单 JSON（`NULL` 继承上级，子目录只可收缩） |
| `image_blocked`、`image_views`、`image_last_viewed_at` | 单图外链 403 阻断标记、累计访问量与最近访问时间 |
| `storage_mode`、`storage_meta` | 存储模式：`direct`（云端 Bot API 直传，≤20 MiB）或 `mtproto`（本地客户端直传，≤2 GiB），附带 JSON 扩展信息 |
| `sync_seq` | 单调递增同步版本号，支撑本地客户端按 `(sync_seq, id)` 游标增量拉取 |
| `created_at`、`deleted_at` | 创建时间与软删除时间（软删除同样递增 `sync_seq` 以同步给本地镜像） |

其他云端表与配置：

- **`sync_meta`**：保存单调递增的全局序号 `entries_seq`，每次新增、修改或软删除 `entries` 时同步递增并写入 `entries.sync_seq`。
- **`folder_file_links`**：为公开目录内的文件和子目录分配独立的 18 字符短码，按原目录分享和项目复用。
- **`api_tokens`**：保存动态上传与 WebDAV 凭证（仅存 `SHA-256` 哈希 `token_hash` 与前缀 `token_prefix`），包含上传范围 `scope`（`none` / `image` / `all`）、WebDAV 权限 `webdav_access`（`none` / `read` / `readwrite`）、可选默认目录 `default_folder_id`、状态 `status`（`active` / `revoked`）以及累计与 UTC 每日配额统计字段。
- **KV `site:config`**：保存站点标题 `title`、描述 `description` 与云端单文件上限 `maxUploadMiB`（`1–20`）。

### 本地客户端 SQLite 与磁盘存储

本地客户端数据位于 `<data_dir>`（默认 `./data`）：

| 本地存储 | 用途 |
| --- | --- |
| SQLite `entries` | 与云端同构的目录/文件全量镜像，承载本地毫秒级列表、搜索与 WebDAV 路径解析 |
| SQLite `sync_state` | 增量同步游标（`last_seq`、`last_id`、`head_seq`、`last_sync_at`） |
| SQLite `tg_peers` | 持久化的存储频道 `chat_id` 与 `access_hash` 绑定凭证 |
| SQLite `kv_cache` | 持久化云端 `site_config` 缓存，保障桌面客户端启动 0ms 渲染配置 |
| `cache/thumbs/` | 缩略图磁盘 LRU 缓存（固定上限 64 MiB） |
| `cache/media/` | 媒体预览磁盘 LRU 缓存（默认上限 200 MiB，可在设置中调整 `0–4096 MiB`） |
| `tmp/`、`webview2/`、`desktop.log` | 上传临时分片、WebView2 用户数据目录与轮转日志文件（上限 5 MiB） |

## 核心工作流程

### 1. 云端上传、下载、防外嵌与删除

- **上传**：浏览器或外部凭证按文件提交。Worker 校验目录权限与单文件大小（≤20 MiB），经 Bot A `sendDocument` 写入存储频道并入库 D1（递增 `sync_seq`）。
- **下载与防外嵌**：对于 `storage_mode = 'direct'` 文件，Worker 通过 Bot A `getFile` 转发字节；对 `storage_mode = 'mtproto'` 大文件，网页端明确标注为「客户端大文件」并提示通过本地客户端打开。公开分享页（`/s/<code>`）与受保护下载接口（`/api/share/<code>/download`）携带 `Cross-Origin-Resource-Policy: same-origin`、`X-Frame-Options: SAMEORIGIN` 与 `Sec-Fetch-*` 校验，禁止被外部站点或 Markdown 嵌入；图床直链（`/i/<code>.<ext>`）校验图床状态、阻断标记与目录链 Referer 白名单后，利用 `caches.default` 缓存字节并异步累加访问数。
- **删除**：先在 D1 软删除记录并撤销相关分享，再尝试删除 Telegram 原消息（受 Telegram 消息删除时效与权限限制，界面会反馈未确认删除的数量）。

### 2. 双 Bot 分工与实时双向同步

- **Bot A（云端 Worker）**：负责网页与 API 凭证的轻量上传、图床直链分发与公开分享下载。
- **Bot B（本地客户端 MTProto）**：负责本地 ≤2 GiB 大文件直传、流媒体分片拉取、缩略图读取以及监听存储频道实时消息事件。独立双 Bot 设计避免同一 Token 并发拉取更新互相踢掉。
- **本地 → 云端**：本地客户端通过 MTProto 将大文件上传至存储频道后，调用 `POST /api/entries/register` 登记元数据到云端 D1（`storage_mode = 'mtproto'`），并立即写入本地 SQLite 镜像。
- **云端 → 本地**：云端网页、图床 API 或云端 WebDAV 写入的新文件会向存储频道发帖；本地 Bot B 收到频道新消息更新事件后，经短暂防抖立即触发 `GET /api/sync` 增量同步（即使网络短暂抖动，后台每 `interval_seconds` 秒仍会增量兜底同步）。

### 3. 本地分层预览与缓存加速链路

1. **启动与目录读取**：`GET /api/config` 直接返回 SQLite `kv_cache`（0ms）并在后台异步刷新；`GET /api/entries` 读取本地 SQLite 后异步批量调用 `channels.getMessages`（单次最多 100 条）预热当页文件的 MTProto 文档句柄。
2. **图片缩略图（`?thumb=1`）与文件预览**：
   - 先基于条目元数据计算强 `ETag`，命中请求头 `If-None-Match` 直接返回 `304 Not Modified`，完全不触碰磁盘与网络；
   - 命中 `cache/thumbs` 或 `cache/media` 磁盘 LRU 缓存直接返回；
   - 缩略图优先从 Telegram 文档原生 `Thumbs` 拉取（通常仅数 KB），缺失时下载原图并由 Go 本地生成 360px JPEG 后落盘缓存；
   - 若开启 `prefer_cloud_preview` 且为 ≤20 MiB 云端 `direct` 文件，优先通过复用了 HTTP/2 连接池与共享代理（`proxy_cloud`）的云端客户端拉取，失败自动回退本地 MTProto；
   - 大文件流式播放（`/stream/` 与 `/dav/`）通过 MTProto 媒体专用 DC 连接池与最多 4 分片流水线并发预读，支撑 `206 Partial Content` 秒级拖动。

### 4. 桌面端通道隔离与热重载安全模型

- **双通道监听**：`runtime.Manager` 同时维护两条 HTTP 通道：
  - `ModeInternal`（`127.0.0.1:0` 随机端口）：专供桌面 WebView2 使用，通过一次性启动令牌签发 `HttpOnly; SameSite=Lax` 的 `tcd_desktop` Cookie 鉴权，不受 `enable_web_ui` 开关影响。
  - `ModeExternal`（`cfg.Server.Listen`，默认 `127.0.0.1:8788`）：按请求动态校验 `enable_web_ui` 与 `enable_webdav`；当两项同时关闭时优雅释放端口，同一端口切换开关时不撕毁套接字以避免 Windows `WSAEADDRINUSE`。
- **本地配置安全**：`/api/local/config`、`test-cloud`、`bind-channel`、`clear-cache` 仅允许内部桌面通道或外部本机回环调用；返回给前端的所有密钥均做掩码脱敏，保存时留空保持原值不变。

## HTTP 与 WebDAV 接口

### 云端 Worker 接口

管理员接口需携带 `Authorization: Bearer <ADMIN_TOKEN>`；公开分享通过短码授权。

| 方式 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查 |
| GET | `/api/public-shares?offset=<n>` | 列出首页有效公开分享入口 |
| GET / PUT | `/api/config` | 读取公开配置 / 管理员修改站点设置 |
| GET | `/api/session` | 校验管理员密钥 |
| GET | `/api/sync?after_seq=<n>&after_id=<id>&limit=<n>` | 本地客户端增量同步目录/文件变更与最新 `head_seq` |
| POST | `/api/entries/register` | 本地客户端 MTProto 上传后登记大文件元数据至 D1 |
| GET | `/api/entries` | 管理端列表、搜索（支持 `recursive=1`）、筛选与分页 |
| PATCH / DELETE | `/api/entries/<id>` | 修改元数据（重命名、移动、标签、分享、图床、白名单、阻断）/ 软删除 |
| GET | `/api/entries/<id>/download` | 管理员下载（仅限 `direct` 文件） |
| GET / POST | `/api/folders` | 读取目录树 / 新建目录 |
| POST | `/api/upload?parent=<id>&name=<name>` | 管理端上传（≤20 MiB，支持 `subpath`、`tags`） |
| POST | `/api/image`、`POST /api/image/<目录ID>` | 图床凭证上传 API（支持 `path`/`dir` 与 `tags`） |
| POST | `/api/external/upload?path=<路径>&name=<文件名>` | 具备 `all` 权限凭证上传任意文件（支持 `tags`、`mkdir=1`） |
| POST | `/api/external/image?path=<图床目录路径>` | 按路径指定图床目录上传 |
| GET / POST / PATCH / DELETE | `/api/tokens`、`/api/tokens/<id>`、`/api/tokens/<id>/rotate` | 管理动态 API 凭证、WebDAV 权限、日配额、作废与轮换 |
| GET | `/api/links` | 管理端公开分享列表 |
| GET | `/i/<code>.<ext>` | 图床直链分发（校验图床状态、单图阻断 `403`、Referer 白名单与访问统计） |
| GET | `/s/<code>` | 打开公开文件夹或单文件分享 |
| GET / POST | `/api/inbox/<code>` | 浏览公开目录、访客上传与 `action=mkdir` 新建子目录 |
| GET | `/api/share/<code>/download` | 通过短码下载公开文件 |
| WebDAV | `/dav`、`/dav/*` | 云端 WebDAV 挂载点（≤20 MiB，支持管理员密钥或具备 `webdav_access` 的 API 凭证） |

### 本地客户端扩展接口

本地客户端完全兼容上述管理端 UI 所需接口（`/api/config`、`/api/entries`、`/api/folders`、`/api/upload` 等自动走本地 SQLite/MTProto，`/api/links` 与 `/api/tokens` 透明代理至云端），并新增以下本地接口：

| 方式 | 路径 | 用途 |
| --- | --- | --- |
| GET / PUT | `/api/local/config` | 读取脱敏后的 `config.toml` 与运行状态 / 原子保存并热生效 |
| POST | `/api/local/test-cloud` | 测试云端 Worker 地址与 `ADMIN_TOKEN` 连通性 |
| POST | `/api/local/bind-channel` | 触发 MTProto 频道绑定并持久化 `access_hash` |
| POST | `/api/local/clear-cache` | 清空本地磁盘缩略图、媒体预览与系统打开缓存 |
| POST | `/api/local/open-entry` | 仅桌面内部通道：音视频签发内存单文件临时流令牌直连外部/默认播放器秒播，普通文件复用缓存或落盘 `<data_dir>/cache/open/` 后调用系统默认应用打开 |
| POST | `/api/local/pick-file` | 仅桌面内部通道：唤起 Wails 原生文件选择框选取外部播放器 `.exe` |
| POST | `/api/local/sync`（`?full=1`） | 立即触发增量同步或全量重建镜像 |
| GET | `/api/local/status` | 查看镜像统计、同步游标、MTProto 与代理状态 |
| GET | `/api/local/transfers` | 查看当前大文件上传任务进度 |
| GET | `/api/entries/<id>/preview?thumb=1` | 分层缓存缩略图与原图预览（支持 `ETag` / `304`） |
| GET / HEAD | `/stream/<id>`、`/stream/<id>/<filename>` | 支持 `206 Partial Content` 的本地流媒体与下载直链（`?download=1`） |
| WebDAV | `/dav/` | 本地全速 WebDAV（≤2 GiB 读写与播放器拖动） |

## 对外上传、图床与 WebDAV 接入

### 1. 动态 API 凭证与外部上传

1. 登录 `/admin` 后进入「**API 凭证**」页面，点击「新建凭证」，按需配置上传范围（`仅限图床上传` / `全网盘外部上传` / `无`）、WebDAV 权限（`无` / `只读` / `读写`）、可选默认目录以及每日次数与流量上限（按 `00:00 UTC` 重置）。明文密钥仅在创建或轮换时展示一次。
2. 外部上传接口沿用云端单文件上限（最高 20 MiB / 20,971,520 字节）。

例如，将本地 `视频.mp4` 上传至 `/公开/抖音`（凭证需具备 `all` 权限；若凭证已绑定默认目录，则 `path` 为相对路径；可附加 `tags=演示,备份` 与 `mkdir=1`）：

| 参数 | 位置 | 示例 |
| --- | --- | --- |
| `path` | URL 查询参数 | `/公开/抖音` |
| `name` | URL 查询参数 | `视频.mp4` |
| `tags` | URL 查询参数 | `标签1,标签2` |
| `Authorization` | 请求头 | `Bearer <API 凭证>` |
| 文件内容 | 请求正文 | 本地文件原始字节 |

Windows PowerShell 示例：

```powershell
$path = [Uri]::EscapeDataString('/公开/抖音')
$name = [Uri]::EscapeDataString('视频.mp4')
$url = "https://drive.example.com/api/external/upload?path=$path&name=$name"
Invoke-RestMethod -Method Post -Uri $url `
  -Headers @{ Authorization = "Bearer $env:DRIVE_API_TOKEN" } `
  -ContentType 'video/mp4' -InFile 'C:\Videos\视频.mp4'
```

curl 示例：

```bash
curl --request POST \
  --url 'https://drive.example.com/api/external/upload' \
  --url-query 'path=/公开/抖音' \
  --url-query 'name=视频.mp4' \
  --header "Authorization: Bearer ${DRIVE_API_TOKEN}" \
  --header 'Content-Type: video/mp4' \
  --data-binary '@视频.mp4'
```

成功返回 HTTP `201` 和 `{"id":"<文件 ID>"}`（图床图片额外返回 `url`、`markdown`、`html`、`bbcode`）。常见错误码：`400` 参数无效或空文件、`401` 凭证无效或作废、`403` 权限不足或目录未开图床、`404` 目标目录不存在、`409` 路径有歧义、`413` 文件超限、`429` 达到今日配额上限。

### 2. 图床专属 API（PicGo / ShareX / Typora）

图床上传仅限管理员或有效 API 凭证调用：

- **通用入口（绑定默认目录或单图床目录适用）**：`POST https://drive.example.com/api/image`
- **指定图床目录入口**：`POST https://drive.example.com/api/image/<目录ID>`
- **按路径上传入口**：`POST https://drive.example.com/api/external/image?path=/图床/2026/12`
- **支持参数**（URL 查询参数或 `multipart/form-data` 字段）：
  - `path` / `dir`：可选子目录路径（最多自动创建 16 层并继承图床属性）；
  - `tags`：逗号分隔标签（最多 8 个，单个 ≤ 24 字符）。
- **PicGo / ShareX 配置**：
  - API 地址：`https://drive.example.com/api/image/<目录ID>?path=2026/12&tags=blog`（凭证已绑定默认目录时可省略 `<目录ID>`）
  - POST 参数名：`file` · JSON 路径：`url`
  - 自定义请求头：`{"Authorization": "Bearer <API凭证>"}`
- **curl 示例**：
  ```bash
  curl -X POST "https://drive.example.com/api/image?path=2026/12&tags=blog,cover" \
    -H "Authorization: Bearer ${DRIVE_API_TOKEN}" \
    -F "file=@demo.png"
  ```
- **响应示例（HTTP `201`）**：
  ```json
  {
    "id": "22222222-2222-2222-2222-222222222222",
    "parent_id": "33333333-3333-3333-3333-333333333333",
    "tags": ["blog", "cover"],
    "image_code": "AbCdEf123456",
    "url": "https://drive.example.com/i/AbCdEf123456.png",
    "markdown": "![demo.png](https://drive.example.com/i/AbCdEf123456.png)",
    "html": "<img src=\"https://drive.example.com/i/AbCdEf123456.png\" alt=\"demo.png\">",
    "bbcode": "[img]https://drive.example.com/i/AbCdEf123456.png[/img]"
  }
  ```

### 3. 图床防盗链与单图阻断

- **目录级 Referer 白名单**：支持 `example.com` 和 `*.example.com`。子目录未设时继承父目录，单独设置时只能收缩不可放宽；一旦目录树启用白名单，`/i/` 请求固定拒绝空 `Referer` 与非白名单来源（`403`）。
- **单链接阻断与重置短码**：可随时对单张图片执行「阻断外链」（返回 `403`，可随时恢复）或「重置短码」（旧链接立即 `404` 失效并清零统计）。

### 4. WebDAV 挂载（云端 vs 本地）

- **云端 WebDAV**：地址 `https://<你的域名>/dav`，Basic Auth 用户名任意（如 `drive`），密码填管理员 `ADMIN_TOKEN` 或具备 `webdav_access` 权限的 API 凭证；适合远程轻量读写（≤20 MiB）。
- **本地 WebDAV**：地址 `http://127.0.0.1:8788/dav/`（默认免密，可在客户端设置配置用户名密码）；流量通过本地 MTProto 直连 Telegram，支持最高 **2 GiB** 读写与视频播放器 `Range` 拖动播放。

## 存储容量边界与平滑频道扩容

### 1. Telegram 单频道容量与消息条数边界

- **总字节容量（无上限）**：Telegram 官方对单个私有频道累计存放的总数据量没有 TB 总额上限，仅限制单条消息附件体积（云端标准 Bot API 下载上限 `20 MiB`；本地客户端 MTProto Bot 协议单文件上限 `2,000 MiB` / 约 `2 GiB`）。
- **单频道消息条数（约 `1,000,000` 条活跃窗口上限）**：
  - 频道内每发送一条消息，`message_id` 从 `1` 单调自增（**删除历史消息不会回收或回退 `message_id` 序号**）。
  - Telegram 服务端对单个频道/超级群组维护的活跃可检索历史窗口约为 **100 万条消息**。当频道累计消息数跨过约 100 万条后，最早期跌出活跃窗口的老 `message_id` 在通过 MTProto `channels.getMessages` 刷新 `file_reference` 时会返回空消息，导致最早那批文件无法继续拉取。
  - **单消息直存优势**：本项目采用 **「1 个文件 = 1 条消息」**（本地客户端 2 GiB 大文件亦作为单条原生文档消息直传，不做 20 MiB 多消息切片），不会出现切片网盘“传 1 万个大视频耗尽 100 万条消息额度”的放大问题，实际可承载近百万级独立文件。

### 2. 关联平台配额与写入速率水位线

- **Cloudflare D1 数据库容量**：D1 免费版（Workers Free）单库体积上限为 **`500 MB`**（按每条 `entries` 索引及轻量媒体元数据约 `0.6 ~ 1.2 KB` 估算，约可容纳 **35 万 ~ 60 万个文件索引**，会早于单频道 100 万条消息上限先一步到达提醒水位；升级 Workers Paid 后单库上限扩展至 **`10 GB`**）。
- **单频道持续写入频率（`FLOOD_WAIT`）**：Telegram 对 Bot 向同一频道发帖有约 **20 条/分钟（持续均值）** 的速率风控；大批量零碎小文件突发写入会触发 `429 Too Many Requests` / `FLOOD_WAIT` 秒级冷却（云端与本地上传链路均已内置自动退避重试）。

### 3. 无缝切换新存储频道扩容操作（无需迁移历史文件）

得益于 `entries` 表在每一行文件记录上均**独立持久化了写入时的 `telegram_chat_id`**，且本地客户端流媒体读取（`resolveEntryChatMsg`）与 `tg_peers` 频道 `access_hash` 缓存均**优先按文件自身的 `telegram_chat_id` 动态寻址**，当单个频道累计消息数接近水位线（例如达到 80 万条）时，可直接按以下步骤平滑“换盘”扩容：

1. **保留旧频道权限**：**切勿**将 Bot A 与 Bot B 从旧存储频道 A 中移除，继续保留其管理员权限，以确保历史文件仍可按原 `telegram_chat_id` 正常读取、流式播放与同步删除。
2. **准备并绑定新频道**：新建私有频道 B，将 Bot A 与 Bot B 拉入频道 B 并授予管理员权限。
3. **切换写入目标频道**：
   - 将云端 Cloudflare Worker 环境变量 `TELEGRAM_STORAGE_CHAT_ID` 更新为新频道 B 的数字 ID（`-100...`）；
   - 在本地桌面客户端「设置 → Telegram 通道」（或 `config.toml` 的 `storage_chat_id`）更新为新频道 B，并执行一次「绑定频道」捕获频道 B 的 `access_hash`。
4. **无缝续存生效**：切换完成后，所有新上传文件自动写入新频道 B，所有存量老文件自动路由回旧频道 A，全程零停机、零数据搬迁。

## 运维与排查

- **云端登录失败**：核对 Cloudflare Worker 环境变量 `ADMIN_TOKEN` 与访问域名。
- **网页端和访客均无法上传**：检查云端 Bot A 的 `TELEGRAM_BOT_TOKEN`、`TELEGRAM_STORAGE_CHAT_ID` 与频道发帖权限，先用小文件确认链路。
- **网页端提示「客户端大文件」无法下载**：该文件为 `storage_mode = 'mtproto'`（由本地客户端上传），受 Telegram 官方 Bot API 20 MiB 限制无法经由 Worker 转发，请使用本地客户端打开、下载或播放。
- **本地客户端频道绑定超时**：确认 Bot B 已加入同一存储频道并具备管理员权限，点击「绑定频道」后在频道内发送一条任意消息（或网页端上传小文件）即可触发捕获 `access_hash`。
- **本地加载或预览偏慢**：确认桌面端「网络与加速」已启用系统代理且开启「云端请求走代理（`proxy_cloud`）」；查看 `<data_dir>/desktop.log` 获取详细的 MTProto 与代理诊断日志。
- **备份与迁移**：保留 Cloudflare D1 数据库（索引、分享短码与凭证）、KV `site:config` 以及 Telegram 存储频道访问权限即可完整恢复；本地 SQLite 镜像与磁盘缓存属于可重建状态，随时可通过「全量重建镜像」重新生成。
