# Telegram Cloud Drive

基于 **Cloudflare Workers + D1 + KV + Telegram** 的轻量个人云盘，采用 **「云端轻量网页 + 本地桌面/命令行客户端」双端协同架构**：

- **云端（Cloudflare Workers）**：零服务器成本，承载公开分享入口、访客收件箱、防盗链图床（`/i/`）、动态分权 API 凭证、云端 WebDAV（`/dav`）以及 ≤20 MiB 轻量管理界面。
- **本地客户端（Go + Wails v3 桌面端 `tcd-desktop` / 命令行 `tcd-client`）**：通过 **MTProto 直连 Telegram** 突破 Bot API 限制，支持最高 **2 GiB** 单文件直传与任意大小下载，自带 Local-First SQLite 目录镜像、磁盘 LRU 媒体缓存、本地全速 WebDAV（`/dav/`）与支持拖动进度条的 `Range` 流媒体（`/stream/`），界面与云端网页无缝一致。

## 云端网页 vs 本地客户端

| 能力维度 | 云端网页（Cloudflare Workers） | 本地客户端（`tcd-desktop` / `tcd-client`） |
| --- | --- | --- |
| 运行环境 | 纯 Serverless，免服务器 | Windows 原生桌面窗口（托盘驻留）或无界面守护进程 |
| 单文件上传 / 下载上限 | ≤ 20 MiB（受官方 Bot API 限制，可在站点设置调低） | **≤ 2 GiB**（MTProto 直连 Telegram，流量不经过 Worker） |
| 浏览与搜索响应 | 请求 Cloudflare D1 | 本地 SQLite 镜像毫秒级响应，后台增量 + 频道消息实时同步 |
| 在线预览与大视频播放 | 图片/音视频/PDF/HTML/MD/TXT/DOCX/XLSX（≤ 20 MiB） | 全格式预览 + 本地磁盘 LRU 缩略图/媒体缓存 + **2 GiB 流式拖动播放** |
| WebDAV 挂载 | `/dav`（≤ 20 MiB，配合 API 凭证分权读写） | 本地 `/dav/`（≤ 2 GiB 读写与播放器直连 `Range` 拖动） |
| 公开分享 / 访客收件箱 / 图床 | 完整支持（同域短链 `/s/`、图床直链 `/i/`、Referer 防盗链） | 与云端共享目录索引，本地直接管理分享、图床与 API 凭证 |

## 核心特性

- **统一高效的文件管理**：支持目录树、列表与网格视图、递归子目录搜索、排序（含图床访问量）、标签筛选、批量移动/删除，以及点击、拖放、剪贴板粘贴、文件夹和文本便签上传；内置中文、English、한국어、日本語四语切换。
- **公开分享与访客收件箱**：文件和目录均可生成 12 位同域短链（`/s/<code>`），支持有效期与随时撤销。普通公开目录允许访客浏览、下载、上传与新建子目录；公开图床目录仅允许访客浏览和下载，禁止上传或提取外链；非图床分享附带防外嵌保护。
- **防盗链图床与外部上传**：支持为任意目录开启图床权限，支持前端自动压缩为 WebP、按子路径自动建目录（最多 16 层）与打标签，一键复制直链 / Markdown / HTML / BBCode；支持目录级可继承/只收紧的 **Referer 白名单**、单图 **403 阻断**、重置短码与访问统计。
- **动态分权 API 凭证与 WebDAV**：后台「API 凭证管理」可签发独立密钥（数据库仅存 SHA-256 哈希），分别授予上传范围（`none` / `image` / `all`）、WebDAV 权限（`none` / `read` / `readwrite`）、默认目录及每日次数/流量上限（按 UTC `00:00` 重置），适配 PicGo、ShareX、Typora、Rclone 等外部工具。
- **原生桌面体验与沉浸式设置**：`tcd-desktop.exe` 基于 Wails v3 + WebView2，支持系统托盘快捷开关外部浏览器 Web UI 与本地 WebDAV、单实例唤醒、`F5`/`Ctrl+R` 刷新、全局禁默认浏览器右键菜单（保留应用自定义菜单），以及独立全窗口四分类图形化设置页（原子写回 `config.toml` 并热生效）。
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
npm run check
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

## 许可证

本项目使用 [MIT License](LICENSE)。项目参考了 [AndySkaura/mifun-storage](https://github.com/AndySkaura/mifun-storage) 的 Telegram 频道存储思路，并为 Cloudflare Workers 及本地 MTProto 客户端实现了独立的数据库、同步协议与接口。
