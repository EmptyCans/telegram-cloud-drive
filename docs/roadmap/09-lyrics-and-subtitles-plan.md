# 音乐歌词与轻量视频字幕工程实施方案

> 整理日期：2026-12-31 · 基线分支：`feat/local-client`（`cd99dd6`）  
> 核心原则：**零第三方重依赖（零 WASM / 零字体包膨胀）、零 D1 表结构变更与零 `storage_meta` 正文入库、云端 Web 与本地桌面端双模一致、重度内封/特效场景与专业本地播放器明确分工**

> [!IMPORTANT]
> **状态：✅ PR 1 → PR 3 已全部完成、浏览器实测验收并重编译桌面与 CLI 可执行文件（2026-12-31）** — 本文档沉淀了歌词（Lyrics）与字幕（Subtitles）的范围边界、架构取舍依据、数据通信契约、UI 交互规格及 3 步原子 PR 实施记录。

---

## 一、 核心边界与架构取舍说明（为什么不实现以下两类功能）

在 Telegram Cloud Drive 的「Cloudflare Worker 云端 + Go 本地桌面/CLI MTProto」双运行时架构下，歌词与字幕的工程复杂度呈极端“二八分布”。为保持系统轻量、克制且高可靠，本方案明确**剔除以下两类高成本/高耦合能力**，并记录决策依据如下：

### 1. 取舍一：为什么不实现「视频内封字幕提取」与「复杂特效/图形字幕渲染」（统一交由专业外部播放器）

1. **物理存储结构与 Telegram 分片流式拉取存在根本性 I/O 冲突**
   - 音频文件的内嵌歌词（ID3v2 / Vorbis Comment / MP4 `©lyr`）集中存放在头部几十 KB 的元数据块内，单次读取 `1` 个分片即可完整获取；但视频容器（`.mkv` / `.mp4` / `.ts`）的**内封字幕数据包（Subtitle Packets）是按时间轴与音视频帧交织（Interleaved）散布在整个数 GiB 文件全局的**。
   - 在 Telegram `512 KiB` 分片按需拉取模型下，若针对尚未落盘的远程 `4 GiB` 视频调用 FFmpeg 提取完整内封字幕，解复用器必须从片头扫描至片尾，等价于**为了几十 KB 的字幕文本被迫将整部数 GiB 视频从 Telegram 全量下载一遍**——不仅耗时数分钟、占满 MTProto 连接池，更极易触发 Telegram `FLOOD_WAIT` 限流并直接卡死当前视频播放流。
   - 同时，Chromium / WebView2 的原生 `<video>` 标签对渐进式 HTTP 流（`<video src="/stream/...">`）**不会**暴露容器内封字幕轨（`video.textTracks` 为空），无法靠浏览器原生零成本解出。
2. **复杂特效字幕（重度 ASS）与图形字幕（PGS/VobSub）的前端体积、字体及合成代价失衡**
   - 普通影视对白字幕（`.srt` / `.vtt` 及常规双语对白 `.ass`）仅需几百行原生 JS + DOM 覆盖层即可零开销渲染；但若要 100% 还原动漫字幕组的重度 ASS 特效（卡拉 OK 逐字变色、3D 透视旋转招牌、贝塞尔矢量遮罩绘图 `{\p1}`），必须在前端引入 C++ 编译的 `libass` WebAssembly 引擎（约 `3 MiB`）。
   - 更棘手的是，WASM 沙箱默认无法直接读取操作系统本地字库，必须额外下发 **`10~20 MiB` 的中文字体包**（并额外解包 MKV 内封字体附件），否则中文全部显示为方块乱码；且在 4K 视频下每帧实时光栅化透明 Canvas 覆盖层会显著拉高内存与核显合成负载。至于蓝光原盘 `PGS (.sup)` 与 DVD `VobSub` 则属于纯位图序列流，网页端无 OCR 或完整分流器根本无法解析。
3. **重度内封视频往往伴随浏览器音轨解码失效，既有外部播放器链路体验更优**
   - 凡是携带多语内封字幕、重特效 ASS 或蓝光 PGS 的大体积 `.mkv` 资源，极大概率同时采用 `AC-3 / E-AC-3 / DTS / TrueHD` 音轨，WebView2 原生 `<video>` 本身就会出现有画无声或解码报错。
   - 项目目前已具备成熟的**桌面端「用系统应用打开」**（直接将本地 `/stream/{id}/{name}` Range 流喂给 `PotPlayer / mpv / VLC / IINA`）与**云端「复制临时流地址」**（短时 HMAC 签名流直链）。专业本地播放器可在**单次顺序拉流**中零额外流量同步完成多音轨硬解 + 原生 `libass` / PGS 满血渲染，无需在内置网页预览器中重复造高代价轮子。

---

### 2. 取舍二：为什么「单文件公开分享页（`/s/:fileCode`）」既不支持绑定伴生字幕，也不支持手动加载本地字幕

1. **不支持绑定伴生字幕/外挂歌词 —— 严守最小权限隔离红线，拒绝数据模型与同步复杂度膨胀**
   - **安全隔离红线**：单文件公开短链（`/s/:fileCode`）的安全契约是「仅授权匿名访客读取该单一 `entry_id` 的字节流」，严禁因自动匹配外挂字幕而允许单文件分享接口枚举或探测其所属私有父目录中的其他兄弟文件。
   - **拒绝 Schema 侵入与脆弱的生命周期耦合**：若在数据库新增显式「主文件 ↔ 伴生字幕文件」绑定字段或关联表，不仅需要执行 D1 Schema 迁移、修改云地增量同步协议（`/api/sync/entries`），还会衍生出一整套脆弱的状态一致性边缘问题（例如：主文件取消分享时伴生授权如何回收、伴生字幕被重命名/移出目录/软删除、主副文件过期时间与防盗链策略冲突等）。当用户确实需要连同外挂字幕或外挂 `.lrc` 一起对外分享时，直接使用现有的**公开目录分享（`/s/:folderCode`）**即可在目录授权边界内天然闭环。
2. **不支持手动加载本地字幕/歌词 —— 保持公开单文件交付页「零配置即开即看」的极简只读定位**
   - **角色与使用场景错位**：单文件公开分享页的目标受众是外部免登录访客。访客点开他人分享的视频短链时，本地本就不持有与该视频片源帧率、时间轴相匹配的 `.srt/.ass` 文件，在公开页塞入「加载本地字幕」文件选择器只会制造无意义的界面噪音与理解门槛。
   - **界面与交互克制**：单文件公开页应维持纯粹、干净的只读消费体验，不暴露任何本地文件导入控件。*（注：若单文件分享的是音频且歌词本身已作为 ID3/Vorbis 标签内嵌在该音频文件自身的头部字节中，因读取的是同一已授权文件流且无需任何外部绑定或手动上传控件，可自然展示，不违背本原则。）*

---

## 二、 纳入实现的轻量级功能范围矩阵

| 能力项 | 管理端（`/admin` 云端 & 桌面本地） | 公开目录分享页（`/s/:folderCode`） | 单文件公开分享页（`/s/:fileCode` 及首页 `/` 单文件预览） |
| :--- | :--- | :--- | :--- |
| **音频：同目录外挂歌词自动匹配**（`.lrc` / `.txt`） | ✅ 支持 | ✅ 支持（仅限该分享目录内） | ❌ 不支持（严禁枚举私有父目录，亦不绑定伴生文件） |
| **音频：内嵌标签歌词按需提取**（`LYRICS` / `USLT` / `SYLT` / `©lyr`） | ✅ 支持（云端头部 Range + 本地 Go `mediameta`） | ✅ 支持（`<=20 MiB` 直链头部切片） | ✅ 支持（读取该音频文件自身头部标签，零跨文件访问） |
| **音频：左右双栏展开同步滚动歌词面板**（双语合并、点击跳播、`±0.5s` 校准） | ✅ 支持 | ✅ 支持 | ✅ 仅当音频自身含内嵌歌词标签时展开 |
| **视频：同目录外挂字幕自动匹配**（`.srt` / `.vtt` / 轻量对白 `.ass/.ssa`） | ✅ 支持 | ✅ 支持（仅限该分享目录内） | ❌ 不支持（不绑定伴生字幕） |
| **视频：手动加载本地临时字幕/歌词文件**（纯内存 `FileReader`） | ✅ 仅管理端支持（方便管理员本地校对试看） | ❌ 不提供 | ❌ 不支持（保持极简免打扰公开页） |
| **视频：内封字幕提取 / 重度 ASS WASM 特效 / PGS 图形字幕** | ❌ 不内置（桌面端引导「用系统应用打开」，云端可用「复制临时流地址」） | ❌ 不支持 | ❌ 不支持 |

---

## 三、 数据与通信架构设计

### 1. 严守 D1 `storage_meta` 32 KiB 红线：零数据库迁移、零正文入库
- [`src/worker.js`](../../src/worker.js) 对 `entries.storage_meta` 设有 `32 KiB` 硬上限，且 `/api/entries`、`/api/share/:code` 与 `/api/sync/entries` 均会批量返回该列。
- **硬性约定**：**绝不将任何歌词或字幕正文写入 `entries.storage_meta`**，亦不新增任何 D1 表或列。所有外挂伴生文件与音频内嵌歌词均在**用户实际点开音视频预览时按需发现与拉取**。

### 2. 同目录外挂伴生文件发现协议（含 `>50` 项分页与筛选态兜底）

```mermaid
flowchart LR
  Click["管理端 / 公开目录点击音视频"] --> MemCheck{"当前目录完整未过滤列表已在内存?"}
  MemCheck -- "是 (total <= 已加载数且无类型/标签过滤)" --> Match["前端按主文件名 Stem 匹配同目录伴生文件"]
  MemCheck -- "否 (跨分页或处于筛选态)" --> Query["按需轻量查询一次同目录 q=Stem 候选列表"]
  Query --> Match
  Match --> PostMsg["iframe load 后经 postMessage 注入授权伴生轨道列表"]
  PostMsg --> Player["html-preview.js 按需拉取选中字幕 / 首选歌词"]
```

- **文件命名匹配规则**：设主媒体文件名为 `Movie.2026.1080p.mp4`，去除扩展名后的主干（Stem，大小写不敏感）为 `Movie.2026.1080p`：
  - **精确同名**（最高优先级）：`Movie.2026.1080p.{srt,vtt,ass,ssa}`（视频）或 `Movie.2026.1080p.{lrc,txt}`（音频）；
  - **语言/版本后缀**：`Movie.2026.1080p.<lang>.{srt,vtt,ass,ssa}`（音频对应 `.lrc`），其中 `<lang>` 为常见语言或描述后缀（如 `zh`、`zh-CN`、`chs`、`cht`、`sc`、`tc`、`en`、`ja`、`jp`、`ko`、`双语`、`中英` 等，严格要求紧跟点号 `.` 或下划线 `_` 分隔，避免 `01.mp4` 误匹配 `010.srt`）。
- **跨 iframe 轨道传递方式**：
  - 由父窗口 [`public/media-preview.js`](../../public/media-preview.js) 通过可选钩子 `resolveSidecars(item)` 获取当前文件的授权伴生列表 `[{ id, name, ext, label, lang, url }]`；
  - 在预览 `<iframe>` 触发 `load`（或收到子窗口 `tcd-preview-ready` 消息）后，通过同源 `postMessage({ type: "tcd-preview-sidecars", id: item.id, tracks })` 传入 [`public/html-preview.js`](../../public/html-preview.js)，避免将长 URL 列表塞入 `iframe.src` 查询参数导致超长或破坏缓存键。
  - 若在管理端通过「在新标签页查看」独立打开 `/html-preview?id=<uuid>`（非公开分享态），`html-preview.js` 可在已登录会话下按需回查所属父目录的同名候选；而**单文件公开分享页（`/s/:fileCode`）直接跳过一切外挂发现逻辑且隐藏本地加载入口**。

### 3. 音频内嵌歌词双模按需提取链路
当同目录未匹配到外挂 `.lrc` 时，自动回退探测音频文件自身的内嵌歌词标签：

1. **本地客户端模式（Go `mediameta` 按需端点 `GET /api/local/lyrics/{id}`）**：
   - 支持任意体积音频（包括 `>20 MiB` 的高采样率无损 FLAC / WAV / ALAC / M4A）。
   - 在 [`client/internal/mediameta/audio.go`](../../client/internal/mediameta/audio.go) 与 [`container.go`](../../client/internal/mediameta/container.go) 基础上新增轻量函数 `ExtractLyrics(rs io.ReadSeeker, size int64, fileName string) (lyrics string, synced bool)`：
     - **FLAC / Ogg Vorbis / Ogg Opus**：读取 `VORBIS_COMMENT` 中的 `LYRICS`（优先）与 `UNSYNCEDLYRICS`；
     - **MP3 / WAV (`id3 `)**：读取 ID3v2.2/2.3/2.4 的 `SYLT`/`SLT`（二进制毫秒时间戳同步帧，格式化为标准 LRC）、`USLT`/`ULT` 及 `TXXX:LYRICS`；
     - **M4A / MP4 / MOV**：通过 `Seek` 直达 `moov -> udta -> meta -> ilst -> \xa9lyr`（即使 `moov` 位于大文件末尾亦仅读取 `moov` 块）；
     - **MKA / WebM**：读取头部 `Tags -> SimpleTag (LYRICS)`。
   - 服务端打开流时调用 `stream.SetPrefetchAhead(0)`（仅触达标签所在的 `1` 个 `512 KiB` 分片，且与 `<audio>` 首包高度共享 L1/L2 缓存），提取结果按 `lyrics:<entry_id>:<sync_seq>` 写入内存/本地缓存，返回 `{ has_lyrics: true, format: "lrc" | "plain", content: "..." }`（无歌词返回 `{ has_lyrics: false }` 并标记缓存防重复探测）。
2. **云端 Web 模式（纯浏览器 Range 头部切片解析，零 Worker CPU 负担）**：
   - 对云端可预览音频（`direct` 模式 `<=20 MiB`），前端发起 `Range: bytes=0-262143`（256 KiB；若检测到 ID3v2 / FLAC 元数据总长超过 256 KiB 但 `<= 1 MiB`，最多补读一次至元数据末尾）并在浏览器内存中用纯 JS 解析 `LYRICS` / `USLT` / `SYLT` / `TXXX:LYRICS` / `©lyr`。
   - 复用 [`public/html-preview.js`](../../public/html-preview.js) 现有的 `decodePlainText()` 完成 `UTF-8 / UTF-16 / GB18030` 编码自愈。

---

## 四、 核心模块与 UI/UX 详细设计

### 1. 音频播放器：「左右双栏展开」同步歌词面板（Mineral Studio Deck）

遵循项目现有的 **The Mineral Ledger** 日间设计语言（高对比纯白卡片 `#ffffff`、矿物灰次级层级 `#52525b`、克制的钴蓝焦点色 `#244cc8` / `#1b3ba1`、等宽数字 `tabular-nums`）：

- **自适应单/双栏状态机**：
  - **无歌词态**（如会议录音、语音备忘录、无词纯音乐）：**100% 维持现有 `max-width: 460px` 居中单栏卡片**，不增加空白占位。仅在管理端（`/admin`）底栏右侧提供低调的图标按钮「加载本地歌词」。
  - **有歌词展开态（桌面与宽屏弹窗 `>= 820px`）**：
    - `.tcd-audio-deck.has-lyrics.is-lyrics-open` 平滑过渡为**左右双栏 Studio 卡片**（宽度 `min(860px, calc(100vw - 48px))`，`display: grid; grid-template-columns: minmax(320px, 368px) minmax(0, 1fr)`）：
    - **左栏（播控主舱）**：完整保留现有的「专辑封面 / 类型徽标 + 曲名/歌手/专辑 + 52 柱 Web Audio 实时频谱波形进度条 + 循环/快退/播放/快进/倍速 + 底栏音量/详细统计」，并在底栏右侧新增 **`词` 切换按钮**（`aria-pressed="true/false"`，支持一键收起右栏退回单栏紧凑态，开关状态记忆至 `localStorage`）。
    - **右栏（`.tcd-lyrics-pane` 歌词舞台）**：
      - 左侧以 `1px solid #f0f0f2` 细线与主舱分隔，固定与左栏等高（约 `310~340px`），无需撑破外层预览弹窗高度；
      - 顶部极简工具条：展示当前歌词来源标签（如 `外挂 LRC` / `内嵌歌词`；多份外挂歌词时可下拉切换）与 `-0.5s` / `0.0s` / `+0.5s` 时间轴微调胶囊（偏移量按 `mediaKey` 持久化）；
      - 滚动视口采用上下渐隐遮罩（`mask-image: linear-gradient(to bottom, transparent, #000 14%, #000 86%, transparent)`）；
      - **双语排版与高亮动效**：相同时间戳（容差 `<= 20ms`）的两行自动聚合为同一个 `.tcd-lyric-cue` 节点——主歌词 `15px`（当前激活句 `font-weight: 700; color: #1b3ba1`），双语译文 `12.5px`（`color: #52525b`），非激活句保持柔和灰阶（`#71717a`）；
      - **点击跳播与防抢焦滚动**：鼠标悬停任意歌词行显示浅底高亮与左侧等宽时间戳（如 `01:24`），点击直接将 `audio.currentTime` 定位至该句并开始播放；当用户使用滚轮或触控手动上下翻看歌词时，**自动居中滚动挂起 `4 秒`**，期间不强行拉回，点击跳转或 4 秒无滚动后自动恢复跟随。
  - **窄屏响应式回退（`< 820px`）**：自动折行转为单栏上下堆叠（右栏变为波形下方的 `200px` 高滚动歌词区），确保移动端与小窗口零横向滚动条。
- **LRC 语法边界兼容**：
  - 支持 `[mm:ss.xx]`、`[mm:ss.xxx]`、`[mm:ss:xx]` 及单行多时间戳 `[00:12.00][01:35.50]副歌` 展开排序；
  - 支持 `[offset:+/-ms]` 全局偏移头；
  - 遇到增强型逐字时间戳（如 `<00:12.34>歌<00:12.60>词`）自动剥离尖括号标签平滑降级为整句同步；
  - 无任何时间戳的纯文本歌词（如 `UNSYNCEDLYRICS` 或 `.txt`）自动进入静态自由阅读模式（隐藏偏移微调与点击跳播提示）。

---

### 2. 视频播放器：轻量外挂字幕解析与自定义避让渲染层

- **三级轻量文本格式解析（`public/media-tracks.js`，零外部依赖）**：
  1. **WebVTT (`.vtt`) & SubRip (`.srt`)**：支持毫秒逗号/点号兼容、多行双语拆分（同一时间段内若含两行文本，自动标记第一行为主字幕、第二行为次级副字幕以优化双语字号层次）、基础安全样式标签（`<i>`、`<b>`、`<u>`），忽略 WebVTT 复杂 Region 元数据头。
  2. **轻量级 ASS / SSA 对白解析（`.ass` / `.ssa`，0 WASM）**：
     - 解析 `[Script Info]` 中的 `PlayResX / PlayResY`、`[V4+ Styles]` 中的 `Style` 基础对齐值（`Alignment`），以及 `[Events]` 下的 `Format` 列映射与 `Dialogue:` 记录；
     - 支持 `\N` / `\n` 强制换行、`\h` 硬空格；
     - 支持核心标签：`{\an1}`~`{\an9}` 九宫格方位（将顶部注释/UP主科普 `{\an8}` 准确渲染在画面上方，底部对白 `{\an2}` 渲染在画面下方，彻底避免顶底字幕混叠！）、`{\i1/0}`、`{\b1/0}`、`{\u1/0}`，以及基础主色 `{\c&HBBGGRR&}` / `{\1c&HBBGGRR&}`（对过暗颜色自动做可读性描边兜底）；
     - **矢量绘图与重特效净化**：检测到 `{\p1}`~`{\p9}` 矢量绘图块（直至 `{\p0}` 或行尾）直接静默丢弃该段坐标指令，同时剥离 `\move`、`\fad`、`\org`、`\frz`、`\t(...)`、`\clip(...)` 等动画控制码，保证只呈现干净可读的对白与注释文字，绝不在屏幕上打出坐标乱码。
- **自定义 DOM 字幕覆盖层（`.tcd-video-subtitles`）+ 画中画（PiP）原生镜像**：
  - **挂载层级与旋转解耦**：挂载于 `.tcd-video-player` 全屏容器内部、`<video>` 舞台之上。当用户点击「旋转画面 90°」修正竖屏视频方向时，字幕始终保持水平正向贴底，不会跟着 `<video>` 歪头旋转。
  - **播控栏无感避让**：当底部控制栏（`.tcd-video-chrome`）处于唤起可见态时，底部区域字幕（`an1/an2/an3`）通过 CSS 平滑上移至进度条上方；当鼠标静止进入 `.is-idle` 隐藏控制栏时，字幕自然回落至画面底部黄金阅读位置。
  - **画中画（PiP）自动接力**：由于浏览器独立画中画小窗仅渲染 `<video>` 原生层，播放器监听 `enterpictureinpicture` 时动态创建/启用一条隐藏的 `video.addTextTrack("subtitles")` 并将当前激活轨道的纯文本 Cue（含当前 `offsetSec` 偏移）写入；退出画中画（`leavepictureinpicture`）时自动将原生轨设为 `disabled`，切回高颜值自定义 DOM 层。
- **播控栏 `CC` 字幕菜单交互**：
  - 位置：置于视频右侧控制组（旋转按钮左侧）。若当前已自动匹配并加载同目录外挂字幕，默认自动开启首选轨道（优先匹配当前 UI 语言对应的中/英/双语轨）并点亮 `CC` 指示态。
  - 菜单内容：
    1. **轨道列表**：`关闭` + 已匹配的同目录外挂字幕列表（显示提取后的语言/后缀名与格式徽标，如 `简体中文 · ASS`、`English · SRT`）；
    2. **加载本地字幕…**（**严格仅在管理端 `/admin` 显示**；公开目录页与单文件公开分享页均不渲染该按钮）；
    3. **外观与同步微调**：字号三档（`小` / `标准` / `大`）、背景风格两档（`描边无底` / `半透明暗底`）、时间轴校准（`-0.5s` / `-0.1s` / `0.0s` / `+0.1s` / `+0.5s`）。
  - **专业播放器分流提示**：在桌面客户端模式下，若打开 `.mkv` 等视频且同目录无任何外挂字幕，点击 `CC` 菜单展示轻量提示：「同目录未找到外挂字幕；若含内封或特效字幕，建议点击右侧『用系统应用打开』」。

---

## 五、 安全防护、性能预算与诊断联动

1. **严格零 `innerHTML` 防 XSS**：外挂 `.srt / .vtt / .ass / .lrc` 均视作不可信用户输入。所有歌词与字幕渲染必须 100% 通过 `document.createElement` + `textContent` 构建，任何未在白名单内的 HTML/ASS 标签一律作为纯文本剥离或转义，杜绝通过公开目录上传恶意 `.srt` 触发跨站脚本攻击。
2. **内存与查找复杂度上限保护**：
   - 外挂歌词拉取上限 `1 MiB`（最多解析 `5,000` 行）；外挂字幕拉取上限 `8 MiB`（最多解析 `30,000` 条 Cue），超限流式中断并提示文件过大。
   - 时间轴匹配采用**排序数组 + 上次命中索引邻域快查 + Seek 二分查找**，常规播放期间每次 `timeupdate` 匹配开销为 `O(1)`，任意拖拽跳转为 `O(log N)`，对播放帧率零影响。
3. **工程门禁与四语国际化对齐**：
   - 新增前端共享模块（统一收敛为高内聚的 [`public/media-tracks.js`](../../public/media-tracks.js)）必须同步写入 `admin.html`、`index.html`、`inbox.html`、`html-preview.html` 四个页面的 `<script type="importmap">`，确保 `npm run check` 静态契约校验通过；
   - 新增 UI 文案全部补齐 `zh / en / ja / ko` 四语词条写入 [`public/drive-i18n.js`](../../public/drive-i18n.js)。
4. **开发者诊断控制台（Diagnostics Mode）可观测性接入**：
   - 当开启诊断模式时，自动通过 `recordMediaExperienceEvent()` 上报 `lyrics_load` 与 `subtitle_load` 事件（记录拉取与解析耗时 `dur_ms`、来源 `sidecar` / `embedded_tag` / `local_file`、检测到的字符编码及有效条目数），可直接在诊断控制台「链路瀑布流 → 媒体与图片」中观测排障。

---

## 六、 三步原子 PR 实施路线

| 步骤 | 主题 | 主要涉及文件 | 验收标准 |
| :--- | :--- | :--- | :--- |
| **PR 1** | **歌词与轻量字幕纯函数解析内核及安全/编码单测** | `public/media-tracks.js`（新建）、`public/admin.html`、`public/index.html`、`public/inbox.html`、`public/html-preview.html`（同步注册 `importmap`）、`test/media-tracks.spec.js`（新建） | 完成 LRC（含多时间戳、双语同时间戳聚合、逐字标签剥离、纯文本回退）、SRT/WebVTT、轻量 ASS（`Dialogue`、`{\an1~9}`、绘图块过滤）、同名伴生文件匹配规则与音频头部内嵌歌词（ID3 `USLT/SYLT`、Vorbis `LYRICS`、MP4 `©lyr`）纯函数实现；Vitest 单测覆盖 GB18030 解码、恶意 XSS 载荷净化与边界畸形输入，`npm run check && npm test` 全绿。 |
| **PR 2** | **音频内嵌歌词双模按需提取 + 左右双栏展开歌词播放器** | `client/internal/mediameta/lyrics.go` & `lyrics_test.go`（新建）、`client/internal/webui/server.go`（`GET /api/local/lyrics/{id}`）、`public/media-controls.js`、`public/html-preview.js`、`public/style.css`、`public/drive-i18n.js` | 本地客户端支持 `>20 MiB` 无损音频首块按需提取内嵌歌词（`SetPrefetchAhead(0)` 零预读放大），云端模式支持头部 Range 提取；`createAudioPlayer` 实现桌面宽屏左右双栏展开（窄屏上下折叠）、双语高亮居中滚动、点击跳播、手动滚动 4s 防抢焦、`±0.5s` 偏移校准与 `词` 显隐开关；无歌词录音保持原紧凑单栏卡片。 |
| **PR 3** | **同目录外挂伴生文件发现 + 视频自定义字幕层、PiP 镜像与 `CC` 菜单** | `public/media-preview.js`、`public/modules/entries.js`、`public/inbox.js`、`public/html-preview.js`、`public/media-controls.js`、`public/style.css`、`public/drive-i18n.js` | 管理端 `/admin` 与公开目录 `/s/:folderCode` 自动匹配同目录外挂字幕与歌词（含跨分页 `q=Stem` 轻量兜底）；视频播放器上线 `CC` 菜单、底栏避让 DOM 字幕层、九宫格方位、字号/底衬/`±0.5s` 校准与画中画 `TextTrack` 镜像；**严格验证单文件公开分享页（`/s/:fileCode`）既不请求任何外部伴生文件，也不渲染手动加载本地字幕/歌词按钮**；重编译桌面端与 CLI 可执行文件回归通过。 |
