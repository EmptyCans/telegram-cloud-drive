package tg

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gotd/td/bin"
	"github.com/gotd/td/session"
	"github.com/gotd/td/telegram"
	"github.com/gotd/td/telegram/dcs"
	"github.com/gotd/td/tg"
	"github.com/gotd/td/tgerr"

	"github.com/innboom/telegram-cloud-drive/client/internal/config"
	"github.com/innboom/telegram-cloud-drive/client/internal/diag"
	"github.com/innboom/telegram-cloud-drive/client/internal/store"
)

type peerCaptured struct {
	chatID     int64
	accessHash int64
	title      string
}

type cachedDoc struct {
	location    *tg.InputDocumentFileLocation
	dcID        int
	size        int64
	thumbSize   string
	inlineThumb []byte
	expiresAt   time.Time
}

type Engine struct {
	cfg        *config.Config
	store      *store.Store
	client     *telegram.Client
	usingProxy bool

	runCtx    context.Context
	runCancel context.CancelFunc
	runDone   chan struct{}
	runErr    error

	filePoolMu     sync.Mutex
	filePools      map[int]*managedDCPool
	primaryFastSem chan struct{}

	docMu      sync.RWMutex
	docCache   map[string]cachedDoc
	docFlight  map[string]chan struct{}
	chunkCache *ChunkCache

	bindMu    sync.Mutex
	bindWaits map[int64]chan peerCaptured

	changeMu       sync.RWMutex
	onStorageEvent func(reason string)
	onExit         func(err error)
}

func (e *Engine) SetOnStorageEvent(fn func(reason string)) {
	e.changeMu.Lock()
	e.onStorageEvent = fn
	e.changeMu.Unlock()
}

func (e *Engine) SetOnExit(fn func(err error)) {
	e.changeMu.Lock()
	e.onExit = fn
	e.changeMu.Unlock()
}

func (e *Engine) emitExit(err error) {
	e.changeMu.RLock()
	fn := e.onExit
	e.changeMu.RUnlock()
	if fn != nil {
		fn(err)
	}
}

func (e *Engine) emitStorageEvent(reason string) {
	e.changeMu.RLock()
	fn := e.onStorageEvent
	e.changeMu.RUnlock()
	if fn != nil {
		fn(reason)
	}
}

func NewEngine(cfg *config.Config, st *store.Store) (*Engine, error) {
	if err := cfg.ValidateTelegram(); err != nil {
		return nil, err
	}
	prefetchChunks := (cfg.Telegram.DownloadPrefetchMiB * 1024 * 1024) / downloadChunkSize
	sharedCap := prefetchChunks * 8
	if sharedCap < 64 {
		sharedCap = 64
	}
	if sharedCap > 256 {
		sharedCap = 256
	}
	return &Engine{
		cfg:            cfg,
		store:          st,
		primaryFastSem: make(chan struct{}, 2),
		docCache:       make(map[string]cachedDoc),
		docFlight:      make(map[string]chan struct{}),
		chunkCache:     NewChunkCache(sharedCap),
		bindWaits:      make(map[int64]chan peerCaptured),
	}, nil
}

// ChannelIDFromChatID converts a Bot API channel chat ID (-1001234567890) to raw MTProto channel_id (1234567890).
func ChannelIDFromChatID(chatID int64) (int64, error) {
	s := strconv.FormatInt(chatID, 10)
	if strings.HasPrefix(s, "-100") && len(s) > 4 {
		id, err := strconv.ParseInt(strings.TrimPrefix(s, "-100"), 10, 64)
		if err == nil && id > 0 {
			return id, nil
		}
	}
	if chatID > 0 {
		return chatID, nil
	}
	return 0, fmt.Errorf("无效的 Telegram 频道 ID: %d（期望形如 -1001234567890）", chatID)
}

func ChatIDFromChannelID(channelID int64) int64 {
	if channelID < 0 {
		return channelID
	}
	v, err := strconv.ParseInt("-100"+strconv.FormatInt(channelID, 10), 10, 64)
	if err != nil {
		return -channelID
	}
	return v
}

func (e *Engine) Start(ctx context.Context) error {
	effectiveProxy, proxySource := ResolveProxyURL(e.cfg.Proxy.URL)
	dialFn, err := BuildDialer(effectiveProxy)
	if err != nil {
		return err
	}
	dispatcher := tg.NewUpdateDispatcher()
	captureEntities := func(uctx context.Context, entities tg.Entities) {
		for _, ch := range entities.Channels {
			if ch == nil || ch.AccessHash == 0 {
				continue
			}
			chatID := ChatIDFromChannelID(ch.ID)
			if err := e.store.SavePeerAccessHash(uctx, chatID, ch.AccessHash, ch.Title); err != nil {
				log.Printf("[tg] 保存频道 access_hash 失败: %v", err)
			}
			e.notifyBindWaiter(peerCaptured{chatID: chatID, accessHash: ch.AccessHash, title: ch.Title})
		}
	}
	dispatcher.OnNewChannelMessage(func(uctx context.Context, entities tg.Entities, u *tg.UpdateNewChannelMessage) error {
		captureEntities(uctx, entities)
		if u != nil {
			if msg, ok := u.Message.(*tg.Message); ok {
				if peer, ok := msg.PeerID.(*tg.PeerChannel); ok && ChatIDFromChannelID(peer.ChannelID) == e.cfg.Telegram.StorageChatID {
					e.emitStorageEvent(fmt.Sprintf("new_message#%d", msg.ID))
				}
			}
		}
		return nil
	})
	dispatcher.OnEditChannelMessage(func(uctx context.Context, entities tg.Entities, _ *tg.UpdateEditChannelMessage) error {
		captureEntities(uctx, entities)
		return nil
	})
	dispatcher.OnDeleteChannelMessages(func(_ context.Context, _ tg.Entities, u *tg.UpdateDeleteChannelMessages) error {
		if u != nil && ChatIDFromChannelID(u.ChannelID) == e.cfg.Telegram.StorageChatID {
			e.emitStorageEvent(fmt.Sprintf("delete_messages(%d)", len(u.Messages)))
		}
		return nil
	})

	proxyDesc := "直连（未检测到系统/环境变量代理）"
	if effectiveProxy != "" {
		proxyDesc = fmt.Sprintf("代理 %s (%s)", effectiveProxy, proxySource)
	}
	e.usingProxy = effectiveProxy != ""
	log.Printf("[tg] 正在连接 Telegram MTProto（%s）...", proxyDesc)

	var lastConnErrMu sync.Mutex
	var lastConnErr error

	baseResolver := dcs.Plain(dcs.PlainOptions{Dial: dialFn})
	client := telegram.NewClient(e.cfg.Telegram.APIID, e.cfg.Telegram.APIHash, telegram.Options{
		SessionStorage:    &session.FileStorage{Path: e.cfg.SessionPath()},
		Resolver:          newProxySafeResolver(baseResolver, e.usingProxy),
		UpdateHandler:     dispatcher,
		DialTimeout:       10 * time.Second,
		ExchangeTimeout:   15 * time.Second,
		RequestTimeout:    func(bin.Encoder) time.Duration { return 45 * time.Second },
		FilePoolSize:      4,
		FileConnRequests:  4,
		FileDCRegularOnly: e.usingProxy,
		UploadPoolSize:    int64(e.cfg.Telegram.UploadThreads),
		OnConnDead: func(ev telegram.ConnDeadEvent) {
			if ev.Err == nil || errors.Is(ev.Err, context.Canceled) {
				return
			}
			diag.RecordDCDisconnect(ev.DC, ev.Err)
			lastConnErrMu.Lock()
			lastConnErr = ev.Err
			lastConnErrMu.Unlock()
			log.Printf("[tg] DC %d 连接失败: %v", ev.DC, ev.Err)
		},
	})
	e.client = client

	runCtx, cancel := context.WithCancel(context.Background())
	e.runCtx = runCtx
	e.runCancel = cancel
	e.runDone = make(chan struct{})
	ready := make(chan error, 1)

	go func() {
		defer close(e.runDone)
		var started bool
		err := client.Run(runCtx, func(innerCtx context.Context) error {
			status, err := client.Auth().Status(innerCtx)
			if err != nil {
				ready <- fmt.Errorf("telegram auth status: %w", err)
				return err
			}
			if !status.Authorized {
				if _, err := client.Auth().Bot(innerCtx, e.cfg.Telegram.BotToken); err != nil {
					ready <- fmt.Errorf("telegram bot auth failed: %w", err)
					return err
				}
			}
			started = true
			ready <- nil
			<-innerCtx.Done()
			return nil
		})
		e.runErr = err
		select {
		case ready <- err:
		default:
		}
		if started && runCtx.Err() == nil {
			e.emitExit(err)
		}
	}()

	connectTimer := time.NewTimer(30 * time.Second)
	defer connectTimer.Stop()

	select {
	case err := <-ready:
			if err != nil {
				cancel()
				<-e.runDone
				return err
			}
			diag.Global().SetDCPoolsProvider(e.SnapshotFilePools)
			diag.Global().SetL1CacheStatsProvider(e.chunkCache.MemoryStats)
			return nil
	case <-connectTimer.C:
		cancel()
		<-e.runDone
		lastConnErrMu.Lock()
		cause := lastConnErr
		lastConnErrMu.Unlock()
		hint := ""
		if effectiveProxy == "" {
			hint = "；未检测到系统代理，如网络无法直连 Telegram，请开启系统代理或在 config.toml 的 [proxy] 中填写 socks5://127.0.0.1:端口 或 http://127.0.0.1:端口"
		}
		if cause != nil {
			return fmt.Errorf("连接 Telegram MTProto 超时（30s），最近错误: %w%s", cause, hint)
		}
		return fmt.Errorf("连接 Telegram MTProto 超时（30s）%s", hint)
	case <-ctx.Done():
		cancel()
		<-e.runDone
		return ctx.Err()
	}
}

func (e *Engine) baseContext() context.Context {
	if e != nil && e.runCtx != nil {
		return e.runCtx
	}
	return context.Background()
}

func (e *Engine) Close() error {
	diag.Global().SetDCPoolsProvider(nil)
	diag.Global().SetL1CacheStatsProvider(nil)
	e.closeFilePools()
	if e.runCancel != nil {
		e.runCancel()
	}
	if e.runDone != nil {
		<-e.runDone
	}
	if errors.Is(e.runErr, context.Canceled) {
		return nil
	}
	return e.runErr
}

func (e *Engine) API() *tg.Client {
	return e.client.API()
}

func (e *Engine) SetPersistentChunkStore(store PersistentChunkStore) {
	if e != nil && e.chunkCache != nil {
		e.chunkCache.SetDiskStore(store)
	}
}

func (e *Engine) ClearChunkCache() {
	if e != nil && e.chunkCache != nil {
		e.chunkCache.ClearMemory()
	}
}

func (e *Engine) notifyBindWaiter(p peerCaptured) {
	e.bindMu.Lock()
	ch, ok := e.bindWaits[p.chatID]
	if ok {
		delete(e.bindWaits, p.chatID)
	}
	e.bindMu.Unlock()
	if ok {
		select {
		case ch <- p:
		default:
		}
	}
}

func (e *Engine) ResolveChannel(ctx context.Context, chatID int64) (*tg.InputChannel, error) {
	channelID, err := ChannelIDFromChatID(chatID)
	if err != nil {
		return nil, err
	}
	if hash, ok, err := e.store.GetPeerAccessHash(ctx, chatID); err != nil {
		return nil, err
	} else if ok && hash != 0 {
		return &tg.InputChannel{ChannelID: channelID, AccessHash: hash}, nil
	}

	// Best-effort probe with AccessHash=0 in case Telegram returns the channel metadata for admin bots.
	chats, err := e.API().ChannelsGetChannels(ctx, []tg.InputChannelClass{
		&tg.InputChannel{ChannelID: channelID, AccessHash: 0},
	})
	if err == nil && chats != nil {
		for _, item := range chats.GetChats() {
			if ch, ok := item.(*tg.Channel); ok && ch.ID == channelID && ch.AccessHash != 0 {
				_ = e.store.SavePeerAccessHash(ctx, chatID, ch.AccessHash, ch.Title)
				return &tg.InputChannel{ChannelID: channelID, AccessHash: ch.AccessHash}, nil
			}
		}
	}

	return nil, fmt.Errorf("尚未缓存私有频道 %d 的 access_hash，请先运行 `tcd-client bind-channel` 完成一次频道绑定", chatID)
}

func (e *Engine) BindChannel(ctx context.Context, chatID int64) (int64, string, error) {
	channelID, err := ChannelIDFromChatID(chatID)
	if err != nil {
		return 0, "", err
	}
	// Try fast probe first.
	if ch, err := e.ResolveChannel(ctx, chatID); err == nil {
		chats, gerr := e.API().ChannelsGetChannels(ctx, []tg.InputChannelClass{ch})
		title := ""
		if gerr == nil && chats != nil {
			for _, item := range chats.GetChats() {
				if c, ok := item.(*tg.Channel); ok && c.ID == channelID {
					title = c.Title
				}
			}
		}
		return ch.AccessHash, title, nil
	}

	waiter := make(chan peerCaptured, 1)
	e.bindMu.Lock()
	e.bindWaits[chatID] = waiter
	e.bindMu.Unlock()
	defer func() {
		e.bindMu.Lock()
		delete(e.bindWaits, chatID)
		e.bindMu.Unlock()
	}()

	select {
	case p := <-waiter:
		return p.accessHash, p.title, nil
	case <-ctx.Done():
		return 0, "", ctx.Err()
	}
}

func (e *Engine) DeleteMessages(ctx context.Context, chatID int64, messageIDs []int) error {
	if len(messageIDs) == 0 {
		return nil
	}
	if e.chunkCache != nil {
		e.chunkCache.PurgeMessages(chatID, messageIDs)
	}
	ch, err := e.ResolveChannel(ctx, chatID)
	if err != nil {
		return err
	}
	for start := 0; start < len(messageIDs); start += 100 {
		end := start + 100
		if end > len(messageIDs) {
			end = len(messageIDs)
		}
		batch := messageIDs[start:end]
		err := withFloodRetry(ctx, func() error {
			_, err := e.API().ChannelsDeleteMessages(ctx, &tg.ChannelsDeleteMessagesRequest{
				Channel: ch,
				ID:      batch,
			})
			return err
		})
		if err != nil {
			return err
		}
	}
	return nil
}

const (
	maxFloodWaitDuration = 60 * time.Second
	maxTransientRetries  = 3
)

func parseFloodWaitSeconds(err error) (int, bool) {
	if err == nil || !tgerr.Is(err, "FLOOD_WAIT") {
		return 0, false
	}
	msg := err.Error()
	idx := strings.Index(msg, "FLOOD_WAIT")
	if idx < 0 {
		return 0, false
	}
	rest := msg[idx+len("FLOOD_WAIT"):]
	// Matches both "FLOOD_WAIT (120)" and "FLOOD_WAIT_120".
	start := -1
	end := -1
	for i := 0; i < len(rest); i++ {
		ch := rest[i]
		if ch >= '0' && ch <= '9' {
			if start < 0 {
				start = i
			}
			end = i + 1
		} else if start >= 0 {
			break
		}
	}
	if start < 0 {
		return 0, false
	}
	sec, perr := strconv.Atoi(rest[start:end])
	if perr != nil || sec <= 0 {
		return 0, false
	}
	return sec, true
}

func isTransientRPCError(err error) bool {
	if err == nil || errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return false
	}
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return true
	}
	var netErr net.Error
	if errors.As(err, &netErr) {
		return true
	}
	lower := strings.ToLower(err.Error())
	for _, token := range []string{
		"connection reset",
		"broken pipe",
		"forcibly closed by the remote host",
		"wsarecv",
		"wsasend",
		"connection aborted",
		"unexpected eof",
		"i/o timeout",
	} {
		if strings.Contains(lower, token) {
			return true
		}
	}
	return false
}

func sleepWithContext(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func withFloodRetry(ctx context.Context, fn func() error) error {
	for attempt := 0; attempt < 5; attempt++ {
		err := fn()
		if err == nil {
			return nil
		}
		if sec, ok := parseFloodWaitSeconds(err); ok {
			diag.RecordFloodWait(sec, "tg.channel_rpc")
			if time.Duration(sec)*time.Second > maxFloodWaitDuration {
				return fmt.Errorf("Telegram 触发限流需等待 %ds（超过 %ds 自动等待上限），请稍后重试: %w", sec, int(maxFloodWaitDuration/time.Second), err)
			}
		}
		floodCtx, cancel := context.WithTimeout(ctx, maxFloodWaitDuration)
		ok, waitErr := tgerr.FloodWait(floodCtx, err)
		cancel()
		if !ok {
			if ctx.Err() == nil && errors.Is(waitErr, context.DeadlineExceeded) && tgerr.Is(err, "FLOOD_WAIT") {
				return fmt.Errorf("Telegram 限流等待超过 %ds 上限，请稍后重试: %w", int(maxFloodWaitDuration/time.Second), err)
			}
			return waitErr
		}
	}
	return fn()
}

// withRPCRetry retries both bounded Telegram FLOOD_WAIT responses and transient
// per-chunk transport drops (EOF / TCP reset / proxy hiccup) with exponential backoff.
func withRPCRetry(ctx context.Context, fn func() error) error {
	transientBackoffs := [...]time.Duration{250 * time.Millisecond, 600 * time.Millisecond, 1400 * time.Millisecond}
	transientCount := 0
	floodCount := 0

	for {
		err := fn()
		if err == nil {
			return nil
		}
		if ctx.Err() != nil {
			return err
		}
		if tgerr.Is(err, "FLOOD_WAIT") && floodCount < 5 {
			sec, okSec := parseFloodWaitSeconds(err)
			if okSec {
				diag.RecordFloodWait(sec, "tg.file_rpc")
				if time.Duration(sec)*time.Second > maxFloodWaitDuration {
					return fmt.Errorf("Telegram 触发限流需等待 %ds（超过 %ds 自动等待上限），请稍后重试: %w", sec, int(maxFloodWaitDuration/time.Second), err)
				}
			} else {
				diag.RecordFloodWait(0, "tg.file_rpc")
			}
			floodCtx, cancel := context.WithTimeout(ctx, maxFloodWaitDuration)
			ok, waitErr := tgerr.FloodWait(floodCtx, err)
			cancel()
			if ok {
				floodCount++
				continue
			}
			if ctx.Err() == nil && errors.Is(waitErr, context.DeadlineExceeded) {
				return fmt.Errorf("Telegram 限流等待超过 %ds 上限，请稍后重试: %w", int(maxFloodWaitDuration/time.Second), err)
			}
			return waitErr
		}
		if transientCount < maxTransientRetries && isTransientRPCError(err) {
			backoff := transientBackoffs[transientCount]
			transientCount++
			diag.RecordRPCRetry("tg.file_rpc", backoff, err)
			if serr := sleepWithContext(ctx, backoff); serr != nil {
				return err
			}
			continue
		}
		return err
	}
}
