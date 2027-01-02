# fy-hub

基于 **Cloudflare Workers + D1 + KV + Telegram** 的轻量个人云盘，采用 **「云端轻量网页 + 本地桌面/命令行客户端」双端协同架构**：

- **云端（Cloudflare Workers）**：零服务器成本，承载公开分享入口、访客收件箱、防盗链图床（`/i/`）、动态分权 API 凭证、云端 WebDAV（`/dav`）以及 ≤20 MiB 轻量管理界面。
- **本地客户端（Go + Wails v3 桌面端 `tcd-desktop` / 命令行 `tcd-client`）**：通过 **MTProto 直连 Telegram** 突破 Bot API 限制，支持最高 **2 GiB** 单文件直传与任意大小下载，自带 Local-First SQLite 目录镜像、磁盘 LRU 媒体缓存、本地全速 WebDAV（`/dav/`）与支持拖动进度条的 `Range` 流媒体（`/stream/`），界面与云端网页无缝一致。

## 云端网页 vs 本地客户端功能差异

> 一眼看清双端能力边界、背后的技术原因，以及后续是否可以通过改造抹平差异：

| 功能支持 | 云端网页（Cloudflare Workers） | 本地客户端（`tcd-desktop` / `tcd-client`） | 差异原因 | 是否可通过改造抹平 |
| --- | --- | --- | --- | --- |
| **单文件上传上限** | ≤ 20 MiB（可在站点设置调低至 1–20 MiB；官方 Bot API 上传硬上限 50 MiB，为对齐下载上限主动限制在 20 MiB） | 普通目录 **≤ 2 GiB**（MTProto 直连）；图床目录维持 ≤ 20 MiB | 云端走官方 HTTP Bot API 且需保证网页可下载；本地用独立 Bot B 直连 MTProto 协议 | **部分可抹平**：云端若做分片上传（20 MiB/片）可突破上限，但会破坏图床直链且易触及 Worker 流量/CPU 限制，不建议改造 |
| **单文件下载上限** | 仅支持 ≤ 20 MiB 的云端 `direct` 文件；本地上传的 `mtproto` 大文件仅展示元数据并提示用客户端打开 | **支持任意大小（≤ 2 GiB）**直连下载 | Telegram 官方 HTTP Bot API `getFile` 硬限制 ≤ 20 MiB；MTProto 无此限制 | **无法纯靠 Workers 抹平**（除非自建有公网流量的 Local Bot API Server 或改为分片聚合下载，均违背零服务器架构） |
| **音视频在线预览与拖动（`Range`）** | `/admin` 后台需**先全量下载为 Blob 再播**（≤ 20 MiB）；`/s/` 公开分享超过 512 KiB 可直连流式播放 | **原生 `206` 分片流式播放**，支持 2 GiB 视频秒开与任意拖动进度条（`HEAD` 探测 0ms 读本地 SQLite） | 云端 `/admin` 私有接口需 `Authorization` 请求头，`<video src>` 无法自定义请求头；且 Bot API 不支持对 >20 MiB 文件做分片读取 | **≤ 20 MiB 部分可抹平**（云端可签发短时签名 URL 供 `<video src>` 流播）；**> 20 MiB 大视频拖动无法靠 Workers 抹平** |
| **列表/网格视频封面图** | 自动拉取并截取首帧（云端文件本身 ≤ 20 MiB） | ≤ 20 MiB 视频自动截首帧；**> 20 MiB 视频跳过自动抓取** | 浏览器截首帧需拉取完整视频字节，对大视频自动抓取会拖垮网络与内存 | **本地端可抹平**（后续可改为通过 MTProto 拉取 Telegram 原生视频缩略图 `doc.Thumbs`，或上传时生成小图缓存） |
| **图片缩略图与二次加载** | 经 Cloudflare 边缘与浏览器缓存直接拉取原图 | 本地 SQLite 0ms 读目录 + `ETag 304` + **Telegram 原生缩略图 / Go 360px 缩放 + 磁盘 LRU 缓存** + 可选云端边缘预览加速 | 本地客户端拥有磁盘缓存与 MTProto 原生小图接口；Worker 受无状态与 CPU 时长限制不做在线缩图 | **云端部分可抹平**（可接入 Cloudflare Image Transformations 或上传时额外存一份缩略图，会增加复杂度或成本） |
| **大文档 / 非内置格式打开方式** | 预览弹窗为 **「在新标签页查看」**；> 20 MiB 或浏览器不支持的格式仅能下载 | 桌面端改为 **「用系统应用打开」**：音视频经内存单文件流令牌直连默认/自定义播放器秒播；文档/图片/压缩包复用本地缓存或落盘后拉起系统默认软件 | 浏览器安全沙箱禁止网页读取系统默认程序关联或拉起本机 `.exe`；桌面客户端运行在操作系统原生环境 | **无法在纯网页端抹平**（浏览器安全模型硬限制） |
| **WebDAV 挂载** | `/dav` 支持读写，但**仅限 ≤ 20 MiB 文件**，不支持大视频拖动 | 本地 `/dav/` 支持 **≤ 2 GiB 读写与播放器 `Range` 拖动**，`PROPFIND` 走本地 SQLite 毫秒级响应 | 云端 WebDAV 流量经 Worker + 官方 Bot API；本地 WebDAV 直连本地 SQLite 与 MTProto | **无法靠 Workers 抹平**（受 Bot API 20 MiB 与 Worker 无状态内存限制） |
| **目录浏览与数据实时性** | 直查 Cloudflare D1，绝对实时（受公网延迟影响） | Local-First **SQLite 本地镜像**毫秒级响应；云端变更通过监听频道消息实时增量同步 + 定时轮询兜底 | 本地客户端优先保障零延迟交互与本地 WebDAV 性能，采用最终一致模型 | **架构定位差异（无需抹平）**，当前已具备频道事件秒级同步与一键全量重建 |
| **上传进度与实时速率** | 浏览器直连 Worker，`xhr.upload` 直接显示真实进度（≤ 20 MiB） | 通过 `tx_id` 轮询后端真实 MTProto 分片确认进度 / 云端转发进度，实时展示百分比、已传体积与速率 | 本地模式下浏览器发往 `127.0.0.1` 毫秒级完成，需改由后端反馈真实外网传输进度 | **已抹平**（双端现均展示真实网络上传进度） |
| **设置项职责** | 顶栏「设置」打开**云端站点设置弹窗**（标题、简介、云端 1–20 MiB 上限，存 KV） | 顶栏「设置」进入**全窗口四分类客户端设置页**（云端连接、MTProto、代理、缓存、外部 Web UI/WebDAV、外部播放器与托盘，存 `config.toml`）；不展示云端站点设置 | 避免桌面端把公开站点展示配置与本机运行配置混杂，降低心智负担 | **刻意分工（需要时可抹平）**，若希望桌面端同时改云端站点标题/简介，可在设置页增设子区块 |
| **公开分享、访客收件箱与图床外链** | **完整原生承载**（首页 `/`、短链 `/s/`、访客上传、图床直链 `/i/`、Referer 防盗链与单图 403 阻断） | 本地可管理分享、图床规则与凭证，但对外链接始终由云端域名 24 小时分发（图床上传仍限制 ≤ 20 MiB） | 公开分享与图床外链需要公网固定域名与边缘缓存，不能依赖个人电脑持续在线 | **架构边界（不应由本地替代）**，云端与本地天然互补 |
| **网络代理、系统托盘与原生窗口交互** | 依赖浏览器/系统代理，关掉标签页即退出，保留浏览器默认右键菜单 | 内置自动系统代理识别 / 手动代理 / 云端共用代理（`proxy_cloud`）、托盘驻留、外部端口热启停、原生文件选择器与底层禁用默认浏览器右键菜单 | Wails v3 + Go 桌面壳具备系统级网络与窗口能力；网页受浏览器环境限制 | **无法在纯网页端抹平**（运行环境本质决定） |

## 核心特性

- **统一高效的文件管理**：支持目录树、列表与网格视图、递归子目录搜索、排序（含图床访问量）、标签筛选、批量移动/删除，以及点击、拖放、剪贴板粘贴、文件夹和文本便签上传；内置中文、English、한국어、日本語四语切换。
- **公开分享与访客收件箱**：文件和目录均可生成 12 位同域短链（`/s/<code>`），支持有效期与随时撤销。普通公开目录允许访客浏览、下载、上传与新建子目录；公开图床目录仅允许访客浏览和下载，禁止上传或提取外链；非图床分享附带防外嵌保护。
- **防盗链图床与外部上传**：支持为任意目录开启图床权限，支持前端自动压缩为 WebP、按子路径自动建目录（最多 16 层）与打标签，一键复制直链 / Markdown / HTML / BBCode；支持目录级可继承/只收紧的 **Referer 白名单**、单图 **403 阻断**、重置短码与访问统计。
- **动态分权 API 凭证与 WebDAV**：后台「API 凭证管理」可签发独立密钥（数据库仅存 SHA-256 哈希），分别授予上传范围（`none` / `image` / `all`）、WebDAV 权限（`none` / `read` / `readwrite`）、默认目录及每日次数/流量上限（按 UTC `00:00` 重置），适配 PicGo、ShareX、Typora、Rclone 等外部工具。
- **原生桌面体验与沉浸式设置**：`tcd-desktop.exe` 基于 Wails v3 + WebView2，支持系统托盘快捷开关外部浏览器 Web UI 与本地 WebDAV、单实例唤醒、`F5`/`Ctrl+R` 刷新、全局禁默认浏览器右键菜单（保留应用自定义菜单）、预览弹窗一键「用系统应用打开」（支持默认或自定义外部播放器流式秒播）与真实上传进度/速率展示，以及独立全窗口四分类图形化设置页（原子写回 `config.toml` 并热生效）。
- **多格式在线预览**：内置浏览器预览常见图片、音频、视频、PDF、HTML、Markdown、TXT、DOCX 和 XLSX（媒体播放依赖系统/浏览器解码支持）。

## 云端部署（Cloudflare Workers）

1. Fork 本仓库。在 Cloudflare 控制台 **Workers & Pages** 中创建 Worker，选择 **Connect to Git** 并关联你的仓库与分支。
2. Worker 名称保持与 [wrangler.jsonc](wrangler.jsonc) 中的 `name` 一致，构建命令留空，部署命令使用 `npx wrangler deploy`。Wrangler 会自动执行 `npm run build:preview` 打包预览渲染器，并自动创建或复用绑定的 KV（`CONFIG`）和 D1（`DB`）。
3. 在 Worker 的 **Settings → Variables and Secrets** 中配置以下运行时密钥后重新部署：

| 密钥 | 说明 |
| --- | --- |
| `ADMIN_TOKEN` | 自定义管理员密钥，至少 8 个字符 |
| `TELEGRAM_BOT_TOKEN` | 从 Telegram `@BotFather` 获取（云端 Bot A） |
| `TELEGRAM_STORAGE_CHAT_ID` | 存储频道数字 ID（如 `-1001234567890`），将 Bot 加入频道并授予发帖/删帖管理权限 |

4. 访问 `https://<你的域名>/admin` 登录管理后台。如需接入 PicGo、ShareX、Typora 或云端 WebDAV，请前往后台「**API 凭证**」创建动态凭证，详细接口与示例见 [docs/architecture.md](docs/architecture.md#对外上传图床与-webdav-接入)。

[Cloudflare Git 部署](https://developers.cloudflare.com/workers/ci-cd/builds/) · [自动创建 KV 和 D1](https://developers.cloudflare.com/workers/wrangler/configuration/#automatic-provisioning) · [Worker Secrets](https://developers.cloudflare.com/workers/configuration/secrets/)

## 本地桌面客户端与命令行引擎

本地客户端位于 [client/](client/) 目录（纯 Go 依赖，无需 CGO，不影响 Cloudflare 自动部署）。

1. **构建单文件桌面客户端与 CLI**（需 Go 1.24+、Node.js 22.12+）：
   ```powershell
   .\client\build-desktop.ps1
   ```
   产物输出到 `client/bin/tcd-desktop.exe`（无控制台窗口、内嵌最新前端资源）与 `client/bin/tcd-client.exe`。
2. **图形化引导配置**：直接双击 `tcd-desktop.exe`，首次启动自动进入全窗口「**客户端设置**」页，无需手写配置文件：
   - **云端与同步**：填写 Worker 地址与 `ADMIN_TOKEN` 并点击「测试连接」；
   - **Telegram 通道**：填写 `api_id`、`api_hash`、独立 **Bot B** 的 `bot_token`（建议与云端 Bot A 分开，同为存储频道管理员）及存储频道 ID，点击「绑定频道」；
   - **网络与加速**：自动检测系统代理（或手动指定 HTTP/SOCKS5 代理），可控制云端请求是否走代理、是否开启 ≤20 MiB 云端预览加速及本地磁盘 LRU 缓存上限；
   - **本地服务与桌面**：独立开关外部浏览器 Web UI 与本地 WebDAV（`/dav/` + `/stream/`）、监听端口、WebDAV 鉴权、界面语言及托盘最小化行为。

完整编译选项、配置文件说明、系统托盘操作、CLI 命令与排查指南见 [client/README.md](client/README.md)。

## 本地开发与验证

使用 Node.js 22.12+（云端）与 Go 1.24+（本地客户端）。将 `.dev.vars.example` 复制为 `.dev.vars` 并填入测试密钥：

```sh
# 云端 Worker 语法检查、本地开发与干跑构建
npm ci
npm run db:migrate:local
npm run check
npm test
npm run dev
npm run deploy -- --dry-run

# 本地客户端单元测试与静态检查
go -C client vet ./...
go -C client test ./...
```

本地 D1 和 KV 由 Wrangler 模拟并保存在 `.wrangler/`；上传与下载会真实访问 Telegram，请使用测试频道。

## 项目文档索引

- [docs/architecture.md](docs/architecture.md)：整体双端架构、D1 / SQLite 数据模型、同步与缓存链路、云端与本地 HTTP/WebDAV 接口及运维排查
- [client/README.md](client/README.md)：桌面客户端 `tcd-desktop` 与命令行 `tcd-client` 使用手册、配置项全表与常见问题
- [client/config.example.toml](client/config.example.toml)：本地客户端配置文件完整示例
- [PRODUCT.md](PRODUCT.md)：产品定位、受众边界与能力约束说明
- [DESIGN.md](DESIGN.md)：Mineral Ledger 视觉设计系统规范

## 许可证与致谢

本项目采用 [Apache License 2.0](LICENSE) 开源许可协议分发（上游衍生版权声明见 [NOTICE](NOTICE)）。项目早期衍生自 [innboom/telegram-cloud-drive](https://github.com/innboom/telegram-cloud-drive)（MIT License，参考了 [AndySkaura/mifun-storage](https://github.com/AndySkaura/mifun-storage) 的 Telegram 频道存储思路），现已作为独立项目演进为 Cloudflare Workers 云端与本地 Go/Wails MTProto 客户端双端协同架构。
