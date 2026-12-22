# 技术文档

## 架构

```mermaid
flowchart LR
  Browser["浏览器"] --> Worker["Cloudflare Worker"]
  Worker --> Assets["Workers Static Assets"]
  Worker --> D1["D1 · 文件索引与分享"]
  Worker --> KV["KV · 站点设置"]
  Worker --> Telegram["Telegram Bot API · 文件上传与读取"]
```

前端使用原生 HTML、CSS 和 JavaScript 模块。Worker 使用 Web API 处理请求，静态资源与 API 共用一个域名。`wrangler.jsonc` 定义资源绑定，并将 `/api/*`、`/s/*` 和旧分享路径 `/f/*` 交给 Worker。

| 路径 | 职责 |
| --- | --- |
| `src/worker.js` | 鉴权、数据库初始化和迁移、文件管理、分享路由、Telegram 代理 |
| `public/index.html`、`public/home.js` | 公开分享首页 |
| `public/admin.html`、`public/app.js` | 管理端 |
| `public/inbox.html`、`public/inbox.js` | 公开目录、目录树、访客上传 |
| `public/html-preview.js`、`public/media-types.js` | 浏览器预览及文件类型判断 |
| `src/document-renderers.js`、`src/workbook-*.js` | 文档及工作簿渲染 |

预览构建由 esbuild 打包。Markdown 使用 Marked，文档渲染使用 DOMPurify 清理内容，DOCX 使用 docx-preview，XLSX 使用 read-excel-file 和 JSZip。生成的 `public/document-renderers.js` 由构建流程产出。

## 数据模型

D1 的 `entries` 表保存文件和目录。根级项目的 `parent_id` 为 `NULL`。

| 字段 | 用途 |
| --- | --- |
| `id`、`parent_id`、`kind` | 项目标识、父目录、文件或目录 |
| `name`、`mime`、`size`、`tags` | 名称、媒体类型、字节数及 JSON 标签 |
| `telegram_file_id`、`telegram_message_id`、`telegram_chat_id` | 下载文件和定位 Telegram 原消息 |
| `share_code`、`share_expires_at` | 12 位短码及到期时间，永久分享的到期时间为 `NULL` |
| `image_host`、`image_code` | 目录图床权限标记（`0`/`1`）及图片直链 12 位短码 |
| `referer_allowlist` | 目录可选 Referer 白名单（`NULL` 继承上级，子目录只可收缩） |
| `image_blocked`、`image_views`、`image_last_viewed_at` | 单图外链阻断标记（`0`/`1`）、访问量计数与最近访问时间 |
| `created_at`、`deleted_at` | 创建和软删除时间 |

D1 的 `folder_file_links` 表为公开目录中的文件和子目录保存独立的 18 字符短码。短码按原目录分享和项目分配，同一分享下重新打开同一项目会沿用该短码。

D1 的 `api_tokens` 表保存动态上传凭证（仅存 `SHA-256` 哈希 `token_hash` 与前缀 `token_prefix`），包括权限范围 `scope`（`image` / `all`）、可选默认目录 `default_folder_id`、状态 `status`（`active` / `revoked`），以及累计与按 UTC 日期统计的 `upload_count`、`total_bytes`、`daily_upload_count`、`daily_bytes`、`daily_max_count`、`daily_max_bytes`。

KV 使用 `site:config` 保存 `title`、`description` 和 `maxUploadMiB`。运行时密钥由 Worker 环境提供（`ADMIN_TOKEN`、`TELEGRAM_BOT_TOKEN`、`TELEGRAM_STORAGE_CHAT_ID`）。

首次访问数据库相关接口时会初始化表。升级旧版 D1 时，Worker 会补齐仍有效分享的短码、保留已有短码和有效期，然后移除旧的 `share_token` 字段。

## 请求流程

- **上传**。浏览器按文件提交请求。Worker 校验目标目录和单文件大小，通过 Telegram `sendDocument` 存入频道，再写入 D1。文件夹上传先建目录，再逐个上传文件。
- **下载与防外嵌**。Worker 从 D1 查到 `file_id`，调用 Telegram `getFile`，然后将文件响应转发给浏览器。Telegram Bot Token 保留在服务端。公开分享页面（`/s/<code>`）与受保护下载接口（`/api/share/<code>/download`）附带 `Cross-Origin-Resource-Policy: same-origin`、`X-Frame-Options: SAMEORIGIN` 与 `Sec-Fetch-*` 校验，防止被第三方网站或 Markdown 嵌入；图床直链（`/i/<code>.<ext>`）在校验目录图床状态、单图阻断与目录链 Referer 白名单后，利用 `caches.default` 按 `telegram_file_id` 缓存文件字节（绑定自定义域名时生效）并异步记录访问量。
- **分享**。公开目录及其中的文件和子目录均可通过 `/s/<code>` 打开。随目录公开的项目沿用原分享的有效期和访问范围，撤销原分享或把项目移出其范围后，对应短链会失效。打开子目录后仍可访问原分享范围内的目录树。带旧式 `?file=…` 或 `?folder=…` 的分享地址返回 404。
- **删除**。先在 D1 软删除项目及子项目并撤销分享，再尝试同步删除 Telegram 原消息。Telegram 对消息删除有时间及权限限制，管理端会提示未确认删除的数量。[Telegram Bot API](https://core.telegram.org/bots/api#deletemessage)

## HTTP 接口

管理员接口使用 `Authorization: Bearer <ADMIN_TOKEN>`。公开接口通过短码授权，访问者可以新建目录和上传。重命名、移动、删除等操作需要管理员权限。

| 方式 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/health` | 检查 Worker 是否响应 |
| GET | `/api/public-shares?offset=<n>` | 列出首页可见的有效分享入口 |
| GET / PUT | `/api/config` | 读取公开设置 / 管理员修改设置 |
| GET | `/api/session` | 校验管理员密钥 |
| GET | `/api/entries` | 管理端列表、搜索和分页 |
| GET / POST | `/api/folders` | 读取目录树 / 新建目录 |
| POST | `/api/upload?parent=<id>&name=<name>` | 上传文件（支持 `subpath`、`tags`），图床目录内图片额外返回 `url`、`markdown` 等外链 |
| POST | `/api/image` / `POST /api/image/<目录ID>` | **图床凭证上传 API**（需携带有效 `Authorization: Bearer <API凭证或ADMIN_TOKEN>`，支持 `path`/`dir` 自动建子目录和 `tags`） |
| POST | `/api/external/upload?path=<目录路径>&name=<文件名>` | 使用 `all` 权限凭证上传任意文件（支持 `tags`、`mkdir=1`） |
| POST | `/api/external/image?path=<图床目录路径>` | 按路径指定图床目录的图床上传接口（支持自动建子目录和 `tags`） |
| GET / POST / PATCH / DELETE | `/api/tokens`、`/api/tokens/<id>`、`/api/tokens/<id>/rotate` | 管理员管理动态 API 上传凭证、每日限额、统计、作废与替换 |
| GET | `/i/<code>.<ext>` | 管理员提取的图床图片直链（校验图床状态、单图阻断 `403`、目录链 Referer 白名单，并统计访问量） |
| PATCH / DELETE | `/api/entries/<id>` | 修改项目 / 删除项目 |
| GET | `/api/entries/<id>/download` | 管理员下载 |
| GET | `/api/links` | 管理端分享列表 |
| GET | `/s/<code>` | 打开公开文件夹或单文件分享 |
| GET | `/api/inbox/<code>?offset=<n>` | 浏览短码对应的公开目录 |
| POST | `/api/inbox/<code>?name=<name>` | 访客上传文件 |
| POST | `/api/inbox/<code>?action=mkdir` | 访客新建目录，JSON 正文包含 `name`，响应包含新目录短码 `folder_code` |
| GET | `/api/share/<code>/download` | 通过文件短码下载公开文件 |

### 对外上传接口

1. 登录网盘后台 `/admin`，打开侧栏「**API 凭证**」管理页面，点击「新建凭证」，选择权限范围（`仅限图床上传` 或 `全网盘外部上传`）、可选绑定默认目录，以及可选的每日上传次数与流量上限（按 `00:00 UTC` 重置）。明文密钥仅在创建或替换时展示一次。
2. 需要停用或轮换密钥时，可在后台一键**作废**、**替换密钥**（旧密钥立即失效）或调整限额。凭证的统计信息（今日用量、累计次数、累计字节数、最近使用时间）均保存在 Cloudflare D1 中。
3. 从脚本、PicGo、ShareX 或服务端发起请求，每次上传一个文件。接口沿用后台配置的单文件上限，最高 20 MiB（20,971,520 字节）。

例如，要把本地的 `视频.mp4` 上传到网盘的「根目录 / 公开 / 抖音」，使用具备 `全网盘` 权限的凭证传 `path=/公开/抖音`（若凭证绑定了默认目录，则 `path` 为相对于默认目录的子路径），并用 `name=视频.mp4` 指定保存后的文件名；还可通过 `tags=演示,备份` 打标签，加 `mkdir=1` 自动建子目录。

| 参数 | 位置 | 示例 |
| --- | --- | --- |
| `path` | URL 查询参数 | `/公开/抖音` |
| `name` | URL 查询参数 | `视频.mp4` |
| `tags` | URL 查询参数 | `标签1,标签2` |
| `Authorization` | 请求头 | `Bearer <API 凭证的值>` |
| 文件内容 | 请求正文 | 本地 `视频.mp4` 的原始字节 |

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

成功返回 HTTP `201` 和 `{"id":"<文件 ID>"}`（若目标目录已开启图床权限且上传的是图片，还会同时返回 `url`、`markdown`、`html`、`bbcode`）。失败返回 `{"error":"<原因>"}`。常见状态包括 `400` 参数有误或文件为空、`401` 凭证无效或已作废、`403` 权限不足或目录未开图床、`404` 目标目录不存在、`409` 路径有歧义、`413` 文件超限、`429` 凭证达到今日上传限制。

#### 图床专属 API（需凭证 · 自动建子目录与打标签）

图床上传仅限管理员或拥有有效 API 凭证的客户端使用，不再开放公开免密钥上传：

- **通用入口（绑定默认目录或单图床目录适用）**：`POST https://drive.example.com/api/image`
- **指定图床目录入口**：`POST https://drive.example.com/api/image/<目录ID>`
- **按路径上传入口**：`POST https://drive.example.com/api/external/image?path=/图床/2026/12`
- **支持参数**（可通过 URL 查询参数或 `multipart/form-data` 表单字段传递）：
  - `path` / `dir`：可选子目录路径（如 `2026/12`），不存在时自动逐级创建（最多 16 层）并继承图床属性。
  - `tags`：可选标签，逗号分隔（最多 8 个，单个 ≤ 24 字符）。
- **PicGo / ShareX 配置**：
  - API 地址：`https://drive.example.com/api/image/<目录ID>?path=2026/12&tags=blog`（若凭证已绑定默认目录，可省略 `<目录ID>`，直接写 `https://drive.example.com/api/image`）
  - POST 参数名：`file`
  - JSON 路径：`url`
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

#### 图床防盗链（Referer 白名单）与链接阻断

- **目录级 Referer 白名单**：可在图床目录的「防盗链白名单」设置允许外嵌的域名（支持 `example.com` 和 `*.example.com`）。子目录未设置时继承父目录，子目录单独设置时只能收缩不能放宽。一旦目录树存在生效白名单，`/i/` 外链请求会固定拒绝空 `Referer` 与非白名单来源（返回 `403`）。未设置白名单的目录则不限制 Referer，可直接用于本地 Typora、GitHub Markdown 等场景。
- **单链接阻断与重置短码**：管理后台显示每张图床图片的累计访问量，可随时点击「阻断外链」（`/i/` 返回 `403`）或「重置短码」（使旧链接立即 `404` 失效并生成新短码）。

## 运维与排查

- **登录失败**。核对生产环境的 `ADMIN_TOKEN`，以及正在访问的 Worker 地址。
- **后台和访客均无法上传**。检查生产环境的 Telegram Bot Token、频道 ID 和 Bot 发消息权限。用小文件确认基本流程。
- **分享打开后显示失效**。在链接管理中核对分享状态、有效期和域名。旧版长链接已停用。
- **文件夹上传部分失败**。查看页面列出的失败路径。20 MiB 是单文件默认上限，文件夹内的文件逐个上传。拖放可以保留空目录，文件夹选择器取决于浏览器返回的文件路径。
- **备份和迁移**。保留 D1 索引、KV 配置及 Telegram 频道和 Bot 的访问权限。D1 导出包含文件索引和分享短码，文件本体仍在 Telegram。旧版 Prisma 数据库需要单独迁移。
