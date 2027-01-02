# Telegram Cloud Drive 本地客户端（桌面端 `tcd-desktop` / 命令行 `tcd-client`）

配合云端 Cloudflare Workers（轻量网页 / 图床 / 公开分享网关）使用的纯 Go 本地客户端引擎，支持 Windows 原生桌面窗口（`tcd-desktop`）与无界面守护进程/命令行工具（`tcd-client`）。

> 与云端网页版的逐项功能差异、技术原因及是否可抹平，见 [README.md · 云端网页 vs 本地客户端功能差异](../README.md#云端网页-vs-本地客户端功能差异)。

## 核心能力

- **原生桌面窗口 + 系统托盘（`tcd-desktop.exe`）**：基于 Wails v3 + Windows WebView2，无黑框控制台，单实例运行（重复启动自动唤醒已有窗口），禁用原生浏览器右键菜单并完整保留应用内自定义右键菜单，支持 `F5` / `Ctrl+R` / `Ctrl+Shift+R` 刷新界面，预览弹窗支持一键「用系统应用打开」（音视频经本机内存单文件流令牌直连默认或自定义外部播放器秒播，文档/图片优先复用本地缓存后拉起默认应用）。
- **全窗口沉浸式图形化设置页**：点击顶栏「设置」或托盘「打开客户端设置」后，整个窗口切换为四分类设置中心（**云端与同步**、**Telegram 通道**、**网络与加速**、**本地服务与桌面**），左侧常驻运行状态遥测（`MTProto` / `存储频道` / `外部端口` / `config.toml` 路径），支持脏状态悬浮保存条、`Ctrl+S` 快捷保存、`Esc` 安全返回与即时热重载，无需重启程序。
- **独立控制外部服务端口**：桌面窗口始终通过私有回环通道（`127.0.0.1:0` + `HttpOnly` `tcd_desktop` Cookie）通信；外部端口（默认 `127.0.0.1:8788`）可随时独立开关「外部浏览器 Web UI（`enable_web_ui`）」与「本地 WebDAV 与流媒体（`enable_webdav`）」，两项均关闭时自动释放外部监听端口。
- **MTProto 直连 Telegram（≤ 2 GiB）**：使用独立 Bot B 直连 Telegram 协议，彻底绕过官方 Bot API 的 20 MiB 下载 / 50 MiB 上传限制与 Worker 流量限制；支持并发分片上传、媒体专用 DC 连接池、批量 `channels.getMessages` 元数据预取及 4 分片流水线并发预读。
- **Local-First SQLite 镜像与实时双向同步**：本地浏览、搜索、WebDAV `PROPFIND` 全走 SQLite 镜像毫秒级响应；云端发生的新增/修改会通过监听 Telegram 频道消息实时触发增量同步（辅以定时轮询兜底），本地上传的大文件也会自动登记回云端 D1。
- **分层缓存与预览加速**：SQLite 持久化站点配置缓存（启动 0ms 呈现）、`ETag` / `If-None-Match` `304` 提前短路、本地磁盘 LRU 缩略图与媒体缓存（优先读取 Telegram 原生缩略图，缺失时 Go 本地生成 360px JPEG）、可选 ≤20 MiB 云端 Cloudflare 边缘预览加速（`prefer_cloud_preview`），以及云端请求共用代理（`proxy_cloud`）。
- **本地全速 WebDAV 与 `Range` 流媒体**：挂载 `/dav/` 到资源管理器 / Rclone，或复制 `/stream/<entry_id>/<name>` 到 PotPlayer / VLC / Infuse 播放，完整支持 `206 Partial Content` 任意拖动进度条。

## 1. 编译单文件桌面客户端与 CLI

需要 **Go 1.24+** 与 **Node.js 22.12+**（纯 Go 依赖，无需 CGO）：

```powershell
# 一键构建内嵌最新前端资源的单文件桌面客户端 + CLI（输出到 client/bin/）
.\client\build-desktop.ps1

# 仅编译桌面客户端（无控制台黑框，内嵌 web/public/）
.\client\build-desktop.ps1 -DesktopOnly

# 开发期直接复用仓库 web/public/ 快速编译（修改 web/public/ 后桌面端 F5 即生效）
go -C client build -ldflags "-H=windowsgui" -o bin/tcd-desktop.exe ./cmd/tcd-desktop
go -C client build -o bin/tcd-client.exe ./cmd/tcd-client
```

> **资源加载优先级**：运行时优先自动加载仓库 `web/public/`（或同级 `public/`）目录（便于前端热调）；将 `tcd-desktop.exe` 复制到任意独立目录运行时，自动使用编译时 `-tags embed_public` 嵌入的前端资源。

## 2. 桌面客户端首次配置

直接双击运行 `client/bin/tcd-desktop.exe`：

1. **配置文件自动发现顺序**：
   1. 命令行 `-config <路径>` 显式指定；
   2. 可执行文件同目录 `<exeDir>/config.toml` 或上级目录 `<exeDir>/../config.toml`（便携模式）；
   3. 当前工作目录 `./config.toml` 或 `./client/config.toml`；
   4. 若均不存在，则自动创建并读写 `%AppData%\TelegramCloudDrive\config.toml`。
2. **为什么建议准备两个 Bot（Bot A 与 Bot B）？**
   - 云端 Cloudflare Worker 使用 **Bot A** 调用 HTTP Bot API；本地客户端使用 **Bot B** 维持 MTProto 长连接。
   - 分开两个 Bot 可避免同一 Token 并发拉取更新冲突，同时确保 Bot B 同样被添加为存储频道管理员（具备**发布消息**与**删除消息**权限）。
3. **图形化配置向导**：首次启动尚未配置云端时，自动进入全窗口「客户端设置」页：
   - **云端与同步**：填写 Worker 地址（如 `https://drive.example.com`）与 `ADMIN_TOKEN`，点击「测试连接」确认连通；可按需调整后台同步间隔或执行「全量重建镜像」。
   - **Telegram 通道**：填写从 [my.telegram.org](https://my.telegram.org) 获取的 `API ID` / `API Hash`、Bot B 的 `Bot Token` 与存储频道 ID（如 `-1001234567890`），点击「绑定频道」自动捕获并持久化频道 `access_hash`（若几秒内未自动完成，在存储频道发一条任意消息或从网页上传一个小文件即可捕获）。
   - **网络与加速**：
     - **代理模式**：默认「自动检测」（自动读取环境变量与 Windows 系统代理，如 Clash/v2rayN），也可切换「手动指定」或「直连」；
     - **云端请求走代理（`proxy_cloud`）**：默认开启，让 Cloudflare Worker 同步、管理 API 与云端预览加速与 MTProto 共用同一代理出口（国内网络直连 Cloudflare 较慢时建议保持开启）；
     - **云端预览加速（`prefer_cloud_preview`）**：可选开启，≤20 MiB 云端文件预览优先经 Cloudflare 边缘节点读取，失败自动回退本地 MTProto；
     - **本地媒体缓存上限**：默认 `200 MiB`（`0–4096 MiB`），支持实时查看已缓存体积并一键「清理缓存」。
   - **本地服务与桌面**：独立开关「外部浏览器 Web UI」「本地 WebDAV 与流媒体」、监听地址、WebDAV 鉴权、界面语言、关闭/启动最小化到托盘，以及折叠收起的「高级性能参数」（上传并发线程、下载预读窗口、同步分页大小）。
4. 修改任意项后底部自动浮出保存条，按 **`Ctrl+S`** 或点击「保存并应用」即可原子写回 `config.toml` 并即时热生效。

## 3. 系统托盘快捷操作与快捷键

右键系统托盘图标可快速执行：
- **打开主窗口** / **打开客户端设置** / **重新加载界面**
- **立即增量同步**（手动拉取最新云端变更并刷新视图）
- **启用外部浏览器 Web UI** / **启用本地 WebDAV 与流媒体**（实时写回 `config.toml` 并零中断热切换外部端口）
- **在浏览器中打开 Web UI** / **复制本地 WebDAV 地址**
- **退出**（彻底停止后台服务与托盘驻留）

窗口快捷键：
- `F5` / `Ctrl+R`：刷新界面；`Ctrl+Shift+R`：强制忽略缓存刷新
- 设置页内：`Ctrl+S` 保存并应用；`Esc` 返回网盘（未保存时弹出确认）；左侧分类导航支持方向键切换

## 4. `config.toml` 配置项参考

完整注释模板见 [config.example.toml](config.example.toml)：

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `data_dir` | `./data` | SQLite 镜像、磁盘缓存、WebView2 数据与 `desktop.log` 根目录 |
| `cloud.base_url` | `""` | 云端 Cloudflare Worker 根地址 |
| `cloud.admin_token` | `""` | 与云端 `ADMIN_TOKEN` 一致 |
| `telegram.api_id` / `api_hash` | `0` / `""` | 从 `my.telegram.org` 申请的 MTProto 应用凭证 |
| `telegram.bot_token` | `""` | 独立 Bot B Token（须为存储频道管理员） |
| `telegram.storage_chat_id` | `0` | 存储频道数字 ID（如 `-1001234567890`） |
| `telegram.upload_threads` | `4` | MTProto 上传并发分片线程数（`1–8`） |
| `telegram.download_prefetch_mib` | `4` | MTProto 流式下载预读窗口（`1–32 MiB`） |
| `proxy.url` | `""` | 留空/`auto` 自动检测系统代理；`direct` 强制直连；或填 `http://` / `socks5://` |
| `proxy.proxy_cloud` | `true` | 云端 Worker 请求是否复用上述代理（访问本机回环自动绕过代理） |
| `sync.interval_seconds` | `30` | 后台定时增量同步间隔（`5–3600` 秒） |
| `sync.page_size` | `500` | 单页同步拉取条数（`50–1000`） |
| `server.listen` | `127.0.0.1:8788` | 外部 Web UI / WebDAV / 流媒体监听地址（建议保持仅本机回环） |
| `server.enable_web_ui` | `true` | 是否允许外部浏览器访问本地 Web UI |
| `server.enable_webdav` | `true` | 是否启用本地 WebDAV（`/dav/`）与流媒体（`/stream/`） |
| `server.webdav_username` / `password` | `""` / `""` | 本地 WebDAV Basic Auth 凭据（留空表示本机免密） |
| `server.prefer_cloud_preview` | `false` | ≤20 MiB 云端文件预览是否优先走 Cloudflare 边缘链路 |
| `server.media_cache_max_mib` | `200` | 本地媒体磁盘 LRU 缓存上限（`0–4096 MiB`，`0` 为禁用） |
| `desktop.close_to_tray` | `true` | 点击关闭按钮时最小化到系统托盘而非退出 |
| `desktop.start_minimized` | `false` | 启动时自动隐藏到系统托盘 |
| `desktop.external_player` | `""` | 可选：自定义外部音视频播放器可执行文件路径，留空时自动检测系统默认桌面播放器 |

## 5. 命令行工具（`tcd-client`）

支持 `-config <路径>` 全局参数，不指定时按上述顺序自动查找 `config.toml`：

```powershell
# 启动无界面本地守护进程（Web UI + 本地 WebDAV + 流媒体）
.\client\bin\tcd-client.exe serve

# 仅以云端索引模式启动（不连接 Telegram MTProto，适合联调同步）
.\client\bin\tcd-client.exe serve --cloud-only

# 增量同步 / 全量重建本地 SQLite 镜像
.\client\bin\tcd-client.exe sync
.\client\bin\tcd-client.exe sync --full

# 离线查看目录、状态与频道绑定信息
.\client\bin\tcd-client.exe ls /
.\client\bin\tcd-client.exe ls --sync /Movies
.\client\bin\tcd-client.exe status

# 绑定私有存储频道（持久化 access_hash 到本地 SQLite）
.\client\bin\tcd-client.exe bind-channel

# 目录与大文件操作（MTProto 直传 ≤2 GiB / 流式下载 / 删除）
.\client\bin\tcd-client.exe mkdir /Movies/4K
.\client\bin\tcd-client.exe upload D:\demo.mp4 /Movies/4K/
.\client\bin\tcd-client.exe download /Movies/4K/demo.mp4 D:\downloads\
.\client\bin\tcd-client.exe rm /Movies/4K/demo.mp4
```

外部端口启用时的默认端点（以 `127.0.0.1:8788` 为例）：
- 外部浏览器 Web UI：`http://127.0.0.1:8788/`
- 本地 WebDAV 挂载点：`http://127.0.0.1:8788/dav/`
- 外部播放器直连流地址：`http://127.0.0.1:8788/stream/<entry_id>/<filename>`

## 6. 常见问题排查

- **查看运行日志**：桌面客户端自动将日志写入 `<data_dir>/desktop.log`（超过 5 MiB 自动轮转）。
- **外部端口提示已被占用**：确认没有同时运行 `tcd-client serve` 或其他占用 `8788` 端口的程序；释放端口或修改「本地监听地址」后点击「保存并应用」即可自动重新绑定。
- **缩略图或云端同步较慢**：确认在「网络与加速」中代理模式已识别到本地代理，且已开启「云端请求走代理（`proxy_cloud`）」；已浏览过的缩略图与媒体会落盘至 `<data_dir>/cache/`，二次打开直接命中磁盘缓存与 `304`。
- **更新 exe 时提示文件被占用**：先右键系统托盘选择「退出」彻底关闭后台常驻进程，再重新运行 `.\client\build-desktop.ps1`。
