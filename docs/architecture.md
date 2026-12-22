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
| `created_at`、`deleted_at` | 创建和软删除时间 |

D1 的 `folder_file_links` 表为公开目录中的文件和子目录保存独立的 18 字符短码。短码按原目录分享和项目分配，同一分享下重新打开同一项目会沿用该短码。

KV 使用 `site:config` 保存 `title`、`description`、`maxUploadMiB` 和 `externalUploadEnabled`。旧配置缺少开关时按关闭处理，无需新建 KV 绑定或手动迁移。运行时密钥由 Worker 环境提供。

首次访问数据库相关接口时会初始化表。升级旧版 D1 时，Worker 会补齐仍有效分享的短码、保留已有短码和有效期，然后移除旧的 `share_token` 字段。

## 请求流程

- **上传**。浏览器按文件提交请求。Worker 校验目标目录和单文件大小，通过 Telegram `sendDocument` 存入频道，再写入 D1。文件夹上传先建目录，再逐个上传文件。
- **下载**。Worker 从 D1 查到 `file_id`，调用 Telegram `getFile`，然后将文件响应转发给浏览器。Telegram Bot Token 保留在服务端。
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
| POST | `/api/upload?parent=<id>&name=<name>` | 上传文件，正文为文件字节（图床目录内图片额外返回 `url`、`markdown` 等外链） |
| POST | `/api/image/<公开短码>` | **公开图床免密钥上传 API**（兼容 `multipart/form-data` 与二进制流，支持跨域，直接返回 `url`） |
| POST | `/api/image/<目录ID>` | **私有图床鉴权上传 API**（需 `Authorization: Bearer <ADMIN_TOKEN 或 EXTERNAL_UPLOAD_KEY>`） |
| POST | `/api/external/upload?path=<目录路径>&name=<文件名>` | 使用独立密钥上传任意文件 |
| POST | `/api/external/image?path=<图床目录路径>` | 按路径指定图床目录的外部密钥上传接口 |
| GET | `/i/<code>.<ext>` | 图床及公开分享图片直链（带边缘缓存与跨域支持，可直接用于 `<img>` / Markdown） |
| PATCH / DELETE | `/api/entries/<id>` | 修改项目 / 删除项目 |
| GET | `/api/entries/<id>/download` | 管理员下载 |
| GET | `/api/links` | 管理端分享列表 |
| GET | `/s/<code>` | 打开公开文件夹或单文件分享 |
| GET | `/api/inbox/<code>?offset=<n>` | 浏览短码对应的公开目录 |
| POST | `/api/inbox/<code>?name=<name>` | 访客上传文件 |
| POST | `/api/inbox/<code>?action=mkdir` | 访客新建目录，JSON 正文包含 `name`，响应包含新目录短码 `folder_code` |
| GET | `/api/share/<code>/download` | 通过文件短码下载公开文件 |

### 对外上传接口

1. 在 Cloudflare Worker 的变量和机密中新增 Secret `EXTERNAL_UPLOAD_KEY`，或运行 `npx wrangler secret put EXTERNAL_UPLOAD_KEY`。使用随机、独立的密钥，例如 64 位十六进制字符。接口接受 32–256 个可见 ASCII 字符，密钥不能与 `ADMIN_TOKEN` 相同。密钥只存于 Worker Secret。 [Cloudflare Worker Secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
2. 登录网盘，在「设置」勾选「启用对外上传接口」并保存。开关保存在现有 `CONFIG` 的 `site:config.externalUploadEnabled`。各地区读取到新值可能有延迟，开启和关闭都受 KV 传播时间影响。需要撤销旧密钥时，可在 Worker 中更换或移除该 Secret。 [Cloudflare KV 一致性](https://developers.cloudflare.com/kv/concepts/how-kv-works/#consistency)
3. 从脚本或服务端发起请求，每次上传一个文件。请求正文是文件原始字节。接口沿用后台配置的单文件上限，最高 20 MiB（20,971,520 字节）。

例如，要把本地的 `视频.mp4` 上传到网盘的「根目录 / 公开 / 抖音」，传 `path=/公开/抖音`，并用 `name=视频.mp4` 指定保存后的文件名。路径从网盘根目录开始，使用界面显示的实际目录名。把示例域名换成自己的网盘域名，并在调用环境中设置 `EXTERNAL_UPLOAD_KEY`。

| 参数 | 位置 | 示例 |
| --- | --- | --- |
| `path` | URL 查询参数 | `/公开/抖音` |
| `name` | URL 查询参数 | `视频.mp4` |
| `Authorization` | 请求头 | `Bearer <EXTERNAL_UPLOAD_KEY 的值>` |
| 文件内容 | 请求正文 | 本地 `视频.mp4` 的原始字节 |

Windows PowerShell 示例：

```powershell
$path = [Uri]::EscapeDataString('/公开/抖音')
$name = [Uri]::EscapeDataString('视频.mp4')
$url = "https://drive.example.com/api/external/upload?path=$path&name=$name"
Invoke-RestMethod -Method Post -Uri $url `
  -Headers @{ Authorization = "Bearer $env:EXTERNAL_UPLOAD_KEY" } `
  -ContentType 'video/mp4' -InFile 'C:\Videos\视频.mp4'
```

curl 示例：

```bash
curl --request POST \
  --url 'https://drive.example.com/api/external/upload' \
  --url-query 'path=/公开/抖音' \
  --url-query 'name=视频.mp4' \
  --header "Authorization: Bearer ${EXTERNAL_UPLOAD_KEY}" \
  --header 'Content-Type: video/mp4' \
  --data-binary '@视频.mp4'
```

`path` 和 `name` 均为必填查询参数，需要 URL 编码。`path=/` 表示网盘根目录，其他路径按现有文件夹名称逐层匹配，最多 32 层。接口不会创建目录。目标路径中有同名目录时返回冲突，以免上传到错误位置。持有密钥的调用方可向任一现有网盘目录上传，并继承该目录已有的分享可见性。

成功返回 HTTP `201` 和 `{"id":"<文件 ID>"}`（若目标目录已开启图床权限且上传的是图片，还会同时返回 `url`、`markdown`、`html`、`bbcode`）。失败返回 `{"error":"<原因>"}`。常见状态包括 `400` 参数有误或文件为空、`401` 密钥无效、`403` 开关关闭、`404` 目标目录不存在、`409` 路径有歧义、`413` 文件超限。

#### 图床专属 API（公开免密钥 / 私有鉴权）

在后台为任意目录开启「图床权限」后，目录顶部会自动给出对应的上传 API 地址（公开图床访客页面也会直接展示该免密钥 API）：

1. **公开图床（免密钥，开箱即用）**：
   - **API 地址**：`https://drive.example.com/api/image/<分享短码>`（无需任何密钥，也无需开启对外上传开关；撤销目录分享或关闭图床权限后自动失效）
   - **PicGo / ShareX 配置**：POST 参数名 `file`，JSON 路径 `url`，自定义请求头**留空**。
   - **curl 示例**：
     ```bash
     curl -X POST "https://drive.example.com/api/image/<分享短码>" -F "file=@demo.png"
     ```
2. **私有图床（需密钥，仅限本人上传）**：
   - **API 地址**：`https://drive.example.com/api/image/<目录ID>`
   - **鉴权请求头**：`Authorization: Bearer <ADMIN_TOKEN>`（若已配置并开启对外上传开关，也可使用 `EXTERNAL_UPLOAD_KEY`；也可按路径调用 `POST /api/external/image?path=/图床`）。
   - **curl 示例**：
     ```bash
     curl -X POST "https://drive.example.com/api/image/<目录ID>" \
       -H "Authorization: Bearer ${ADMIN_TOKEN}" \
       -F "file=@demo.png"
     ```
- **响应示例（HTTP `201`）**：
  ```json
  {
    "id": "22222222-2222-2222-2222-222222222222",
    "image_code": "AbCdEf123456",
    "url": "https://drive.example.com/i/AbCdEf123456.png",
    "markdown": "![demo.png](https://drive.example.com/i/AbCdEf123456.png)",
    "html": "<img src=\"https://drive.example.com/i/AbCdEf123456.png\" alt=\"demo.png\">",
    "bbcode": "[img]https://drive.example.com/i/AbCdEf123456.png[/img]"
  }
  ```

## 运维与排查

- **登录失败**。核对生产环境的 `ADMIN_TOKEN`，以及正在访问的 Worker 地址。
- **后台和访客均无法上传**。检查生产环境的 Telegram Bot Token、频道 ID 和 Bot 发消息权限。用小文件确认基本流程。
- **分享打开后显示失效**。在链接管理中核对分享状态、有效期和域名。旧版长链接已停用。
- **文件夹上传部分失败**。查看页面列出的失败路径。20 MiB 是单文件默认上限，文件夹内的文件逐个上传。拖放可以保留空目录，文件夹选择器取决于浏览器返回的文件路径。
- **备份和迁移**。保留 D1 索引、KV 配置及 Telegram 频道和 Bot 的访问权限。D1 导出包含文件索引和分享短码，文件本体仍在 Telegram。旧版 Prisma 数据库需要单独迁移。
