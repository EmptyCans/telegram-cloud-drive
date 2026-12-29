package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"mime"
	"os"
	"os/signal"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/innboom/telegram-cloud-drive/client/internal/cloud"
	"github.com/innboom/telegram-cloud-drive/client/internal/config"
	"github.com/innboom/telegram-cloud-drive/client/internal/runtime"
	"github.com/innboom/telegram-cloud-drive/client/internal/store"
	"github.com/innboom/telegram-cloud-drive/client/internal/syncer"
	"github.com/innboom/telegram-cloud-drive/client/internal/tg"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintf(os.Stderr, "错误: %v\n", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	rootFlags := flag.NewFlagSet("tcd-client", flag.ContinueOnError)
	cfgPath := rootFlags.String("config", "", "配置文件路径（默认自动查找同目录或用户配置目录的 config.toml）")
	rootFlags.Usage = printUsage
	if err := rootFlags.Parse(args); err != nil {
		return err
	}
	rest := rootFlags.Args()
	if len(rest) == 0 {
		printUsage()
		return nil
	}

	cmd := rest[0]
	cmdArgs := rest[1:]
	if cmd == "help" || cmd == "-h" || cmd == "--help" {
		printUsage()
		return nil
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if cmd == "serve" {
		return runServe(ctx, *cfgPath, cmdArgs)
	}

	cfg, err := config.Load(*cfgPath)
	if err != nil {
		return err
	}
	if err := cfg.EnsureDataDir(); err != nil {
		return fmt.Errorf("create data dir: %w", err)
	}

	st, err := store.Open(cfg.DBPath())
	if err != nil {
		return err
	}
	defer st.Close()

	switch cmd {
	case "sync":
		return runSync(ctx, cfg, st, cmdArgs)
	case "ls":
		return runList(ctx, cfg, st, cmdArgs)
	case "mkdir":
		return runMkdir(ctx, cfg, st, cmdArgs)
	case "status":
		return runStatus(ctx, cfg, st)
	case "bind-channel":
		return runBindChannel(ctx, cfg, st)
	case "upload":
		return runUpload(ctx, cfg, st, cmdArgs)
	case "download":
		return runDownload(ctx, cfg, st, cmdArgs)
	case "rm":
		return runRemove(ctx, cfg, st, cmdArgs)
	default:
		return fmt.Errorf("未知命令 %q（运行 tcd-client help 查看可用命令）", cmd)
	}
}

func printUsage() {
	fmt.Println(`tcd-client — Telegram Cloud Drive 本地客户端引擎

用法:
  tcd-client [-config config.toml] <命令> [参数]

命令:
  serve [--cloud-only]               启动本地守护进程（Web UI + 本地 WebDAV /dav/ + Range 流媒体 /stream/）
  sync [--full]                      从云端 D1 增量同步目录索引到本地 SQLite
  ls [--sync] [目录路径]             列出本地镜像中的目录内容
  mkdir <目录路径>                   在云端创建目录并同步到本地镜像
  status                             查看本地镜像统计、同步游标与频道绑定状态
  bind-channel                       连接 MTProto 并缓存私有存储频道的 access_hash
  upload [选项] <本地文件> <网盘路径> 通过 MTProto 直传大文件（≤2GB）并登记到云端
  download <网盘路径或ID> [输出路径] 通过 MTProto 流式下载任意大小文件到本地
  rm <网盘路径或ID>                  删除文件（同时尝试用 MTProto 清理频道原消息）`)
}

func newCloudClient(cfg *config.Config) *cloud.Client {
	proxyURL := ""
	if cfg != nil && cfg.Proxy.CloudProxyEnabled() {
		proxyURL, _ = tg.ResolveProxyURL(cfg.Proxy.URL)
	}
	return cloud.NewWithProxy(cfg.Cloud.BaseURL, cfg.Cloud.AdminToken, proxyURL)
}

func runSync(ctx context.Context, cfg *config.Config, st *store.Store, args []string) error {
	fs := flag.NewFlagSet("sync", flag.ContinueOnError)
	full := fs.Bool("full", false, "清空本地镜像后重新全量同步")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if err := cfg.ValidateCloud(); err != nil {
		return err
	}
	if *full {
		if err := st.ResetSyncState(ctx); err != nil {
			return err
		}
	}
	cl := newCloudClient(cfg)
	sy := syncer.New(cl, st, cfg.Sync.PageSize)
	res, err := sy.SyncOnce(ctx)
	if err != nil {
		return err
	}
	fmt.Printf("同步完成: 拉取 %d 页，应用 %d 条变更，当前游标 seq=%d (云端 head=%d)，耗时 %s\n",
		res.Pages, res.AppliedRows, res.LastSeq, res.HeadSeq, res.Elapsed.Round(time.Millisecond))
	return nil
}

func runList(ctx context.Context, cfg *config.Config, st *store.Store, args []string) error {
	fs := flag.NewFlagSet("ls", flag.ContinueOnError)
	doSync := fs.Bool("sync", false, "列出前先执行一次增量同步")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *doSync {
		if err := cfg.ValidateCloud(); err != nil {
			return err
		}
		cl := newCloudClient(cfg)
		if _, err := syncer.New(cl, st, cfg.Sync.PageSize).SyncOnce(ctx); err != nil {
			return err
		}
	}
	targetPath := "/"
	if fs.NArg() > 0 {
		targetPath = fs.Arg(0)
	}
	resolved, err := st.ResolvePath(ctx, targetPath)
	if err != nil {
		return err
	}
	if !resolved.Exists {
		return fmt.Errorf("路径不存在: %s", targetPath)
	}
	if !resolved.IsRoot && resolved.Entry.Kind != "folder" {
		printEntryRow(*resolved.Entry)
		return nil
	}
	var parentID *string
	if !resolved.IsRoot {
		id := resolved.Entry.ID
		parentID = &id
	}
	items, err := st.ListChildren(ctx, parentID)
	if err != nil {
		return err
	}
	if len(items) == 0 {
		fmt.Println("(空目录)")
		return nil
	}
	for _, item := range items {
		printEntryRow(item)
	}
	return nil
}

func ensureRemoteFolderPath(ctx context.Context, cl *cloud.Client, st *store.Store, sy *syncer.Syncer, folderPath string) (*string, error) {
	cleaned := path.Clean("/" + strings.ReplaceAll(folderPath, "\\", "/"))
	if cleaned == "/" {
		return nil, nil
	}
	segments := strings.Split(strings.TrimPrefix(cleaned, "/"), "/")
	var parentID *string
	createdAny := false
	for i, seg := range segments {
		curPath := "/" + strings.Join(segments[:i+1], "/")
		res, err := st.ResolvePath(ctx, curPath)
		if err != nil {
			return nil, err
		}
		if res.Exists {
			if res.Entry.Kind != "folder" {
				return nil, fmt.Errorf("路径中已存在同名文件: %s", curPath)
			}
			id := res.Entry.ID
			parentID = &id
			continue
		}
		created, err := cl.CreateFolder(ctx, parentID, seg)
		if err != nil {
			return nil, err
		}
		id := created.ID
		parentID = &id
		createdAny = true
	}
	if createdAny {
		_, _ = sy.SyncOnce(ctx)
	}
	return parentID, nil
}

func runMkdir(ctx context.Context, cfg *config.Config, st *store.Store, args []string) error {
	if len(args) == 0 {
		return fmt.Errorf("用法: tcd-client mkdir </路径/目录名>")
	}
	if err := cfg.ValidateCloud(); err != nil {
		return err
	}
	cl := newCloudClient(cfg)
	sy := syncer.New(cl, st, cfg.Sync.PageSize)
	if _, err := sy.SyncOnce(ctx); err != nil {
		return err
	}
	cleaned := path.Clean("/" + strings.ReplaceAll(args[0], "\\", "/"))
	if cleaned == "/" {
		return fmt.Errorf("不能创建根目录")
	}
	parentID, err := ensureRemoteFolderPath(ctx, cl, st, sy, cleaned)
	if err != nil {
		return err
	}
	fmt.Printf("目录已就绪: %s (id=%s)\n", cleaned, *parentID)
	return nil
}

func runStatus(ctx context.Context, cfg *config.Config, st *store.Store) error {
	state, err := st.GetSyncState(ctx)
	if err != nil {
		return err
	}
	stats, err := st.Stats(ctx)
	if err != nil {
		return err
	}
	boundText := "未绑定（需运行 bind-channel）"
	if cfg.Telegram.StorageChatID < 0 {
		if hash, ok, err := st.GetPeerAccessHash(ctx, cfg.Telegram.StorageChatID); err == nil && ok && hash != 0 {
			boundText = fmt.Sprintf("已绑定 (chat_id=%d)", cfg.Telegram.StorageChatID)
		}
	}
	effectiveProxy, proxySource := tg.ResolveProxyURL(cfg.Proxy.URL)
	proxyDisplay := "直连"
	if effectiveProxy != "" {
		proxyDisplay = fmt.Sprintf("%s (%s)", effectiveProxy, proxySource)
	}
	fmt.Printf("配置文件:   %s\n", cfg.ConfigPath)
	fmt.Printf("本地数据库: %s\n", cfg.DBPath())
	fmt.Printf("云端地址:   %s\n", cfg.Cloud.BaseURL)
	fmt.Printf("代理设置:   %s\n", proxyDisplay)
	fmt.Printf("频道绑定:   %s\n", boundText)
	fmt.Printf("同步游标:   local_seq=%d / head_seq=%d (最近同步: %s)\n", state.LastSeq, state.HeadSeq, emptyDash(state.LastSyncAt))
	fmt.Printf("镜像统计:   目录 %d · 文件 %d (direct=%d, mtproto=%d) · 总大小 %s\n",
		stats.Folders, stats.Files, stats.DirectFiles, stats.MTProtoFiles, formatBytes(stats.TotalBytes))
	return nil
}

func runBindChannel(ctx context.Context, cfg *config.Config, st *store.Store) error {
	engine, err := tg.NewEngine(cfg, st)
	if err != nil {
		return err
	}
	fmt.Println("正在通过 MTProto 连接 Telegram...")
	if err := engine.Start(ctx); err != nil {
		return err
	}
	defer engine.Close()

	fmt.Printf("已登录 Bot，正在尝试绑定存储频道 %d...\n", cfg.Telegram.StorageChatID)
	fmt.Println("提示：如果几秒内未自动完成，请在存储频道中发送任意一条消息（或从网页端上传一个小文件），客户端将自动捕获频道访问凭证。")
	hash, title, err := engine.BindChannel(ctx, cfg.Telegram.StorageChatID)
	if err != nil {
		return err
	}
	fmt.Printf("频道绑定成功！chat_id=%d title=%q access_hash=%d（已持久化到本地 SQLite）\n",
		cfg.Telegram.StorageChatID, title, hash)
	return nil
}

func runUpload(ctx context.Context, cfg *config.Config, st *store.Store, args []string) error {
	fs := flag.NewFlagSet("upload", flag.ContinueOnError)
	overwrite := fs.Bool("overwrite", false, "若远端存在同名文件则覆盖")
	autoRename := fs.Bool("auto-rename", false, "若远端存在同名文件则自动重命名")
	tagsRaw := fs.String("tags", "", "逗号分隔标签")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() < 1 {
		return fmt.Errorf("用法: tcd-client upload [--overwrite] [--tags a,b] <本地文件路径> [网盘目录或完整路径]")
	}
	localPath := fs.Arg(0)
	remoteArg := "/"
	if fs.NArg() >= 2 {
		remoteArg = fs.Arg(1)
	}
	if err := cfg.ValidateCloud(); err != nil {
		return err
	}

	fi, err := os.Stat(localPath)
	if err != nil {
		return fmt.Errorf("stat %s: %w", localPath, err)
	}
	if fi.IsDir() {
		return fmt.Errorf("不支持直接上传目录，请指定单个文件: %s", localPath)
	}
	f, err := os.Open(localPath)
	if err != nil {
		return err
	}
	defer f.Close()

	cl := newCloudClient(cfg)
	sy := syncer.New(cl, st, cfg.Sync.PageSize)
	if _, err := sy.SyncOnce(ctx); err != nil {
		return err
	}

	// Determine target folder & filename.
	cleanedRemote := path.Clean("/" + strings.ReplaceAll(remoteArg, "\\", "/"))
	var targetDir, targetName string
	if strings.HasSuffix(remoteArg, "/") || cleanedRemote == "/" {
		targetDir = cleanedRemote
		targetName = filepath.Base(localPath)
	} else {
		res, err := st.ResolvePath(ctx, cleanedRemote)
		if err != nil {
			return err
		}
		if res.Exists && res.Entry.Kind == "folder" {
			targetDir = cleanedRemote
			targetName = filepath.Base(localPath)
		} else {
			targetDir = path.Dir(cleanedRemote)
			targetName = path.Base(cleanedRemote)
		}
	}

	// Preflight duplicate check BEFORE uploading gigabytes to MTProto when neither --overwrite nor --auto-rename is enabled.
	fullDestPath := path.Join(targetDir, targetName)
	if !*overwrite && !*autoRename {
		if existing, rerr := st.ResolvePath(ctx, fullDestPath); rerr == nil && existing.Exists {
			return fmt.Errorf("远端已存在同名项目 %s（如需覆盖请加 --overwrite，或加 --auto-rename 自动重命名）", fullDestPath)
		}
	} else if *overwrite {
		if existing, rerr := st.ResolvePath(ctx, fullDestPath); rerr == nil && existing.Exists && existing.Entry.Kind == "folder" {
			return fmt.Errorf("远端目标 %s 是目录，不能用文件覆盖目录", fullDestPath)
		}
	}

	parentID, err := ensureRemoteFolderPath(ctx, cl, st, sy, targetDir)
	if err != nil {
		return err
	}

	engine, err := tg.NewEngine(cfg, st)
	if err != nil {
		return err
	}
	fmt.Println("正在连接 Telegram MTProto...")
	if err := engine.Start(ctx); err != nil {
		return err
	}
	defer engine.Close()

	mimeType := mime.TypeByExtension(filepath.Ext(targetName))
	if mimeType == "" {
		mimeType = "application/octet-stream"
	}

	fmt.Printf("开始上传: %s (%s) -> %s\n", filepath.Base(localPath), formatBytes(fi.Size()), path.Join(targetDir, targetName))
	start := time.Now()
	lastPrint := time.Time{}
	upRes, err := engine.UploadStream(ctx, cfg.Telegram.StorageChatID, targetName, mimeType, f, fi.Size(), func(uploaded, total int64) {
		if time.Since(lastPrint) < 500*time.Millisecond && uploaded < total {
			return
		}
		lastPrint = time.Now()
		pct := 0.0
		if total > 0 {
			pct = float64(uploaded) * 100 / float64(total)
		}
		fmt.Printf("\r上传进度: %5.1f%% (%s / %s)", pct, formatBytes(uploaded), formatBytes(total))
	})
	fmt.Println()
	if err != nil {
		return err
	}

	var tags []string
	for _, t := range strings.Split(*tagsRaw, ",") {
		if trimmed := strings.TrimSpace(t); trimmed != "" {
			tags = append(tags, trimmed)
		}
	}
	metaBytes, _ := json.Marshal(map[string]any{"sha256": upRes.SHA256})

	regReq := cloud.RegisterRequest{
		Parent:      parentID,
		Name:        targetName,
		Mime:        upRes.Mime,
		Size:        upRes.Size,
		StorageMode: "mtproto",
		Tags:        tags,
		StorageMeta: metaBytes,
		Overwrite:   *overwrite,
		AutoRename:  *autoRename,
	}
	if upRes.Size > 0 {
		regReq.TelegramChatID = strconv.FormatInt(upRes.ChatID, 10)
		regReq.TelegramMessageID = strconv.Itoa(upRes.MessageID)
	}

	regResp, err := cl.RegisterEntry(ctx, regReq)
	if err != nil {
		if upRes.MessageID > 0 {
			_ = engine.DeleteMessages(context.Background(), upRes.ChatID, []int{upRes.MessageID})
		}
		return fmt.Errorf("云端登记失败（已尝试回滚频道消息）: %w", err)
	}

	_, _ = sy.SyncOnce(ctx)

	// Reclaim replaced messages safely after filtering any active WebDAV COPY references.
	if len(regResp.Replaced) > 0 {
		candidates, excludedIDs := cloud.ReplacedTelegramRefs(regResp.Replaced, cfg.Telegram.StorageChatID)
		if batches, ferr := st.FilterUnsharedTelegramRefs(ctx, candidates, excludedIDs, cfg.Telegram.StorageChatID); ferr == nil {
			for cid, mids := range batches {
				if cid != 0 && len(mids) > 0 {
					_ = engine.DeleteMessages(ctx, cid, mids)
				}
			}
		}
	}

	fmt.Printf("上传并登记成功！id=%s msg=%d sha256=%s 耗时=%s\n",
		regResp.ID, upRes.MessageID, upRes.SHA256[:12], time.Since(start).Round(time.Millisecond))
	return nil
}

func resolveEntryByPathOrID(ctx context.Context, st *store.Store, arg string) (*store.Entry, error) {
	if !strings.Contains(arg, "/") && !strings.Contains(arg, "\\") && len(arg) == 36 {
		if e, err := st.GetByID(ctx, arg); err == nil {
			return e, nil
		}
	}
	res, err := st.ResolvePath(ctx, arg)
	if err != nil {
		return nil, err
	}
	if !res.Exists || res.IsRoot {
		return nil, fmt.Errorf("未找到文件: %s（可先运行 tcd-client sync 更新本地镜像）", arg)
	}
	return res.Entry, nil
}

func runDownload(ctx context.Context, cfg *config.Config, st *store.Store, args []string) error {
	if len(args) < 1 {
		return fmt.Errorf("用法: tcd-client download <网盘路径或文件ID> [本地输出路径]")
	}
	entry, err := resolveEntryByPathOrID(ctx, st, args[0])
	if err != nil {
		return err
	}
	if entry.Kind != "file" {
		return fmt.Errorf("目标 %q 是目录，不能直接下载", entry.Name)
	}
	outPath := entry.Name
	if len(args) >= 2 {
		outPath = args[1]
		if info, err := os.Stat(outPath); err == nil && info.IsDir() {
			outPath = filepath.Join(outPath, entry.Name)
		}
	}

	var chatID int64 = cfg.Telegram.StorageChatID
	if entry.TelegramChatID != nil && *entry.TelegramChatID != "" {
		if parsed, err := strconv.ParseInt(*entry.TelegramChatID, 10, 64); err == nil {
			chatID = parsed
		}
	}
	msgID := 0
	if entry.TelegramMessageID != nil && *entry.TelegramMessageID != "" {
		msgID, _ = strconv.Atoi(*entry.TelegramMessageID)
	}

	if entry.FileSize() == 0 && msgID == 0 {
		if err := os.WriteFile(outPath, nil, 0o644); err != nil {
			return err
		}
		fmt.Printf("已写入空文件: %s\n", outPath)
		return nil
	}
	if msgID <= 0 {
		return fmt.Errorf("文件缺少 telegram_message_id，无法通过 MTProto 下载")
	}

	engine, err := tg.NewEngine(cfg, st)
	if err != nil {
		return err
	}
	fmt.Println("正在连接 Telegram MTProto...")
	if err := engine.Start(ctx); err != nil {
		return err
	}
	defer engine.Close()

	stream, totalSize, err := engine.OpenStream(ctx, chatID, msgID, entry.FileSize())
	if err != nil {
		return err
	}
	defer stream.Close()

	outDir := filepath.Dir(outPath)
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		return err
	}
	tmpOut, err := os.CreateTemp(outDir, ".tcd-dl-*.part")
	if err != nil {
		return err
	}
	tmpPath := tmpOut.Name()
	committed := false
	defer func() {
		if !committed {
			_ = tmpOut.Close()
			_ = os.Remove(tmpPath)
		}
	}()

	hasher := sha256.New()
	expectedSHA256 := extractExpectedSHA256(entry.StorageMeta)

	fmt.Printf("开始下载: %s (%s) -> %s\n", entry.Name, formatBytes(totalSize), outPath)
	start := time.Now()
	buf := make([]byte, 256*1024)
	var written int64
	lastPrint := time.Time{}
	for {
		n, rerr := stream.Read(buf)
		if n > 0 {
			if _, werr := tmpOut.Write(buf[:n]); werr != nil {
				return werr
			}
			_, _ = hasher.Write(buf[:n])
			written += int64(n)
			if time.Since(lastPrint) >= 400*time.Millisecond || written >= totalSize {
				lastPrint = time.Now()
				pct := 0.0
				if totalSize > 0 {
					pct = float64(written) * 100 / float64(totalSize)
				}
				fmt.Printf("\r下载进度: %5.1f%% (%s / %s)", pct, formatBytes(written), formatBytes(totalSize))
			}
		}
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			fmt.Println()
			return rerr
		}
	}
	fmt.Println()
	if totalSize > 0 && written != totalSize {
		return fmt.Errorf("下载文件大小不完整: 实际 %d 字节，期望 %d 字节", written, totalSize)
	}
	actualSHA256 := hex.EncodeToString(hasher.Sum(nil))
	if expectedSHA256 != "" && !strings.EqualFold(actualSHA256, expectedSHA256) {
		return fmt.Errorf("SHA-256 完整性校验失败: 实际 %s，期望 %s", actualSHA256, expectedSHA256)
	}
	if err := tmpOut.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, outPath); err != nil {
		_ = os.Remove(outPath)
		if rerr := os.Rename(tmpPath, outPath); rerr != nil {
			return rerr
		}
	}
	committed = true
	fmt.Printf("下载完成: %s (%s, sha256=%s, 耗时 %s)\n", outPath, formatBytes(written), actualSHA256[:12], time.Since(start).Round(time.Millisecond))
	return nil
}

func extractExpectedSHA256(meta json.RawMessage) string {
	if len(meta) == 0 {
		return ""
	}
	var parsed struct {
		SHA256 string `json:"sha256"`
	}
	if err := json.Unmarshal(meta, &parsed); err != nil {
		return ""
	}
	s := strings.TrimSpace(parsed.SHA256)
	if len(s) != 64 {
		return ""
	}
	return s
}

func runRemove(ctx context.Context, cfg *config.Config, st *store.Store, args []string) error {
	if len(args) < 1 {
		return fmt.Errorf("用法: tcd-client rm <网盘路径或ID>")
	}
	if err := cfg.ValidateCloud(); err != nil {
		return err
	}
	cl := newCloudClient(cfg)
	sy := syncer.New(cl, st, cfg.Sync.PageSize)
	if _, err := sy.SyncOnce(ctx); err != nil {
		return err
	}
	entry, err := resolveEntryByPathOrID(ctx, st, args[0])
	if err != nil {
		return err
	}

	var batches map[int64][]int
	if cfg.ValidateTelegram() == nil {
		batches, _ = st.CollectUnsharedTelegramRefs(ctx, entry.ID, cfg.Telegram.StorageChatID)
	}
	if _, err := cl.DeleteEntry(ctx, entry.ID); err != nil {
		return err
	}
	// If Telegram credentials are configured, reclaim unshared file/subtree messages via MTProto (no 48h cap).
	if len(batches) > 0 && cfg.ValidateTelegram() == nil {
		if eng, err := tg.NewEngine(cfg, st); err == nil {
			if err := eng.Start(ctx); err == nil {
				for cid, mids := range batches {
					if cid != 0 && len(mids) > 0 {
						_ = eng.DeleteMessages(ctx, cid, mids)
					}
				}
				_ = eng.Close()
			}
		}
	}
	_, _ = sy.SyncOnce(ctx)
	fmt.Printf("已删除: %s (id=%s)\n", entry.Name, entry.ID)
	return nil
}

func runServe(ctx context.Context, cfgPath string, args []string) error {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	cloudOnly := fs.Bool("cloud-only", false, "不连接 Telegram MTProto（仅启动本地索引同步与只读 Web UI/WebDAV）")
	listenOverride := fs.String("listen", "", "覆盖配置文件中的监听地址（例如 127.0.0.1:8788）")
	webDir := fs.String("web-dir", "", "指定前端静态资源目录（默认自动复用仓库 public/ 目录）")
	if err := fs.Parse(args); err != nil {
		return err
	}

	mgr, err := runtime.NewManager(runtime.Options{
		ConfigPath:     cfgPath,
		WebDir:         *webDir,
		DesktopApp:     false,
		CloudOnly:      *cloudOnly,
		ListenOverride: *listenOverride,
	})
	if err != nil {
		return err
	}
	if err := mgr.Start(ctx); err != nil {
		return err
	}
	defer mgr.Close()

	cfg := mgr.Config()
	log.Printf("[serve] 配置文件:     %s", cfg.ConfigPath)
	log.Printf("[serve] 前端资源来源: %s", mgr.WebAssetsLabel())
	if addr := mgr.ExternalAddress(); addr != "" {
		if cfg.Server.WebUIEnabled() {
			log.Printf("[serve] 本地 Web UI:  http://%s/", addr)
		} else {
			log.Printf("[serve] 本地 Web UI:  已关闭（enable_web_ui = false）")
		}
		if cfg.Server.WebDAVEnabled() {
			log.Printf("[serve] 本地 WebDAV:  http://%s/dav/", addr)
			log.Printf("[serve] 本地流媒体:   http://%s/stream/<entry_id>", addr)
		} else {
			log.Printf("[serve] 本地 WebDAV:  已关闭（enable_webdav = false）")
		}
	} else {
		log.Printf("[serve] 外部服务未监听（enable_web_ui 与 enable_webdav 均已关闭）")
	}

	<-ctx.Done()
	log.Printf("[serve] 收到退出信号，正在优雅关闭...")
	return nil
}

func printEntryRow(e store.Entry) {
	if e.Kind == "folder" {
		fmt.Printf("[DIR]  %-8s %10s  %s\n", "-", "-", e.Name)
		return
	}
	fmt.Printf("[FILE] %-8s %10s  %s  (id=%s)\n", e.StorageMode, formatBytes(e.FileSize()), e.Name, e.ID)
}

func formatBytes(n int64) string {
	const unit = 1024
	if n < unit {
		return fmt.Sprintf("%d B", n)
	}
	div, exp := int64(unit), 0
	for v := n / unit; v >= unit; v /= unit {
		div *= unit
		exp++
	}
	return fmt.Sprintf("%.1f %ciB", float64(n)/float64(div), "KMGTPE"[exp])
}

func emptyDash(s string) string {
	if s == "" {
		return "-"
	}
	return s
}
