package tg

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gotd/td/bin"
	"github.com/gotd/td/telegram"
	"github.com/gotd/td/telegram/dcs"
	"github.com/gotd/td/tg"
	"github.com/gotd/td/transport"

	"github.com/innboom/telegram-cloud-drive/client/internal/diag"
)

type fakeCloseInvoker struct {
	closed atomic.Bool
	broken atomic.Bool
}

func (f *fakeCloseInvoker) Invoke(_ context.Context, _ bin.Encoder, _ bin.Decoder) error {
	return nil
}

func (f *fakeCloseInvoker) Close() error {
	f.closed.Store(true)
	return nil
}

type fakeSlotBackend struct {
	baseCtx       context.Context
	dialDelay     time.Duration
	mediaErr      error
	mediaCalls    atomic.Int32
	regularCalls  atomic.Int32
	getFileCalls  atomic.Int32
	failNextSlot  atomic.Bool
	lastCreatedMu chan *fakeCloseInvoker
}

func (b *fakeSlotBackend) baseContext() context.Context {
	return b.baseCtx
}

func (b *fakeSlotBackend) dialMediaOnly(ctx context.Context, _ int) (telegram.CloseInvoker, error) {
	b.mediaCalls.Add(1)
	if b.dialDelay > 0 {
		select {
		case <-time.After(b.dialDelay):
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	if b.mediaErr != nil {
		return nil, b.mediaErr
	}
	inv := &fakeCloseInvoker{}
	return inv, nil
}

func (b *fakeSlotBackend) dialRegular(ctx context.Context, _ int) (telegram.CloseInvoker, error) {
	b.regularCalls.Add(1)
	if b.dialDelay > 0 {
		select {
		case <-time.After(b.dialDelay):
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	inv := &fakeCloseInvoker{}
	if b.lastCreatedMu != nil {
		select {
		case b.lastCreatedMu <- inv:
		default:
		}
	}
	return inv, nil
}

func (b *fakeSlotBackend) uploadGetFile(ctx context.Context, inv telegram.CloseInvoker, req *tg.UploadGetFileRequest) (tg.UploadFileClass, error) {
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	fi, _ := inv.(*fakeCloseInvoker)
	if (fi != nil && fi.broken.Load()) || b.failNextSlot.CompareAndSwap(true, false) {
		return nil, errors.New("connection reset by peer")
	}
	b.getFileCalls.Add(1)
	return &tg.UploadFile{
		Bytes: []byte{byte(req.Offset & 0xff), 0x42},
	}, nil
}

func (b *fakeSlotBackend) warmHandshake(ctx context.Context, _ telegram.CloseInvoker) error {
	return ctx.Err()
}

func TestManagedDCPoolCallerCancelNeverLeaksSlotsAndFallsBackFromMediaOnly(t *testing.T) {
	baseCtx, baseCancel := context.WithCancel(context.Background())
	defer baseCancel()

	backend := &fakeSlotBackend{
		baseCtx:       baseCtx,
		dialDelay:     60 * time.Millisecond,
		mediaErr:      context.DeadlineExceeded,
		lastCreatedMu: make(chan *fakeCloseInvoker, 16),
	}
	pool := newManagedDCPoolWithBackend(backend, 4, true)
	pool.mediaProbeTimeout = 80 * time.Millisecond
	pool.slotDialTimeout = 500 * time.Millisecond
	pool.chunkInvokeTimeout = 500 * time.Millisecond
	defer pool.closeAll()

	// 1. Fire 6 short-lived probes (15ms timeout while dial takes 60ms) — exceeding filePoolMaxSlots (4).
	// In gotd/pool v0.180.0 this permanently leaked all slots; managedDCPool must finish warming cleanly.
	for i := 0; i < 6; i++ {
		shortCtx, cancel := context.WithTimeout(context.Background(), 15*time.Millisecond)
		_, err := pool.invoke(shortCtx, &tg.UploadGetFileRequest{Offset: int64(i * 512), Limit: 512}, nil)
		cancel()
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("probe %d: expected context.DeadlineExceeded, got %v", i, err)
		}
	}

	// Wait deterministically for detached background dials to flip preferMedia and deposit warm regular DC slots
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if !pool.preferMedia.Load() && pool.snapshot().FreeSlots >= 1 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	if pool.preferMedia.Load() {
		t.Fatalf("expected preferMedia to flip false after MediaOnly failure")
	}

	// 2. Subsequent normal chunks must succeed immediately without deadlocking!
	for i := 0; i < 8; i++ {
		ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
		resp, err := pool.invoke(ctx, &tg.UploadGetFileRequest{Offset: int64(i * 512), Limit: 512}, nil)
		cancel()
		if err != nil {
			t.Fatalf("chunk %d after cancelled probes failed: %v", i, err)
		}
		f, ok := resp.(*tg.UploadFile)
		if !ok || len(f.Bytes) != 2 {
			t.Fatalf("chunk %d unexpected response: %#v", i, resp)
		}
	}

	// 3. Poison all currently warm slots and verify automatic eviction + transparent replacement
	var poisoned []*fakeCloseInvoker
	for len(backend.lastCreatedMu) > 0 {
		inv := <-backend.lastCreatedMu
		inv.broken.Store(true)
		poisoned = append(poisoned, inv)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	tracedCtx, trace := diag.WithChunkTrace(ctx)
	resp, err := pool.invoke(tracedCtx, &tg.UploadGetFileRequest{Offset: 4096, Limit: 512}, nil)
	cancel()
	if err != nil || resp == nil {
		t.Fatalf("expected transparent recovery after broken slot eviction, got resp=%v err=%v", resp, err)
	}
	if trace.Route != "dial_regular" && trace.Route != "regular_slot" {
		t.Fatalf("expected chunk trace route populated, got %q", trace.Route)
	}
	closedCount := 0
	for _, inv := range poisoned {
		if inv.closed.Load() {
			closedCount++
		}
	}
	if closedCount == 0 {
		t.Fatalf("expected at least one broken invoker to be closed & evicted")
	}
	poolSnap := pool.snapshot()
	if poolSnap.DCID != 4 || poolSnap.Mode != "regular" || poolSnap.DialFallbacks < 1 || poolSnap.SlotEvictions < 1 {
		t.Fatalf("unexpected DCPoolSnapshot: %+v", poolSnap)
	}
}

type captureResolver struct {
	lastList dcs.List
}

func (c *captureResolver) Primary(_ context.Context, _ int, list dcs.List) (transport.Conn, error) {
	c.lastList = list
	return nil, errors.New("captured")
}

func (c *captureResolver) MediaOnly(_ context.Context, _ int, list dcs.List) (transport.Conn, error) {
	c.lastList = list
	return nil, errors.New("captured")
}

func (c *captureResolver) CDN(_ context.Context, _ int, list dcs.List) (transport.Conn, error) {
	c.lastList = list
	return nil, errors.New("captured")
}

func TestProxySafeResolverStripsIPv6WhenProxyEnabledAndExcludesCDN(t *testing.T) {
	capRes := &captureResolver{}
	res := newProxySafeResolver(capRes, true)

	input := dcs.List{
		Options: []tg.DCOption{
			{ID: 4, IPAddress: "2001:67c:4e8:f004::a", Port: 443, Ipv6: true},
			{ID: 4, IPAddress: "149.154.167.91", Port: 443, Ipv6: false},
			{ID: 4, IPAddress: "149.154.167.222", Port: 443, CDN: true},
			{ID: 5, IPAddress: "2001:b28:f23f:f005::a", Port: 443, Ipv6: true}, // IPv6-only DC 5 preserved
		},
	}

	_, _ = res.MediaOnly(context.Background(), 4, input)
	for _, opt := range capRes.lastList.Options {
		if opt.ID == 4 && opt.Ipv6 {
			t.Fatalf("expected DC 4 IPv6 option stripped when proxy is active and IPv4 exists: %+v", opt)
		}
		if opt.CDN {
			t.Fatalf("expected CDN option excluded from MediaOnly: %+v", opt)
		}
	}
	if len(capRes.lastList.Options) != 2 {
		t.Fatalf("expected 2 remaining options (DC4 IPv4 + DC5 IPv6-only), got %d: %+v", len(capRes.lastList.Options), capRes.lastList.Options)
	}
}
