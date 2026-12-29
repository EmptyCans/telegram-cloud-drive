package tg

import (
	"context"
	"log"
	"math"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gotd/td/telegram"
	"github.com/gotd/td/telegram/dcs"
	"github.com/gotd/td/tg"
	"github.com/gotd/td/tgerr"
	"github.com/gotd/td/transport"

	"github.com/innboom/telegram-cloud-drive/client/internal/diag"
)

const (
	filePoolMaxSlots       = 4
	fileSlotDialTimeout    = 12 * time.Second
	fileMediaProbeTimeout  = 4 * time.Second
	fileChunkInvokeTimeout = 15 * time.Second
	fileMaxMigrateHops     = 2
)

// proxySafeResolver filters raw IPv6 candidates when routing through a proxy (where IPv6
// CONNECT tunnels commonly hang or 502) and excludes CDN DCOptions from MediaOnly resolution.
type proxySafeResolver struct {
	base      dcs.Resolver
	stripIPv6 bool
}

func newProxySafeResolver(base dcs.Resolver, usingProxy bool) dcs.Resolver {
	return proxySafeResolver{
		base:      base,
		stripIPv6: usingProxy,
	}
}

func (r proxySafeResolver) filterList(list dcs.List, dc int, excludeCDN bool) dcs.List {
	if len(list.Options) == 0 {
		return list
	}
	hasIPv4 := false
	if r.stripIPv6 {
		for _, o := range list.Options {
			if o.ID == dc && !o.Ipv6 && (!excludeCDN || !o.CDN) {
				hasIPv4 = true
				break
			}
		}
	}
	filtered := make([]tg.DCOption, 0, len(list.Options))
	for _, o := range list.Options {
		if excludeCDN && o.CDN {
			continue
		}
		if r.stripIPv6 && hasIPv4 && o.ID == dc && o.Ipv6 {
			continue
		}
		filtered = append(filtered, o)
	}
	cp := list
	cp.Options = filtered
	return cp
}

func (r proxySafeResolver) Primary(ctx context.Context, dc int, list dcs.List) (transport.Conn, error) {
	return r.base.Primary(ctx, dc, r.filterList(list, dc, true))
}

func (r proxySafeResolver) MediaOnly(ctx context.Context, dc int, list dcs.List) (transport.Conn, error) {
	return r.base.MediaOnly(ctx, dc, r.filterList(list, dc, true))
}

func (r proxySafeResolver) CDN(ctx context.Context, dc int, list dcs.List) (transport.Conn, error) {
	return r.base.CDN(ctx, dc, r.filterList(list, dc, false))
}

type dcConnSlot struct {
	inv       telegram.CloseInvoker
	mediaOnly bool
}

type dcSlotBackend interface {
	baseContext() context.Context
	dialMediaOnly(ctx context.Context, dcID int) (telegram.CloseInvoker, error)
	dialRegular(ctx context.Context, dcID int) (telegram.CloseInvoker, error)
	uploadGetFile(ctx context.Context, inv telegram.CloseInvoker, req *tg.UploadGetFileRequest) (tg.UploadFileClass, error)
	warmHandshake(ctx context.Context, inv telegram.CloseInvoker) error
}

type engineSlotBackend struct {
	engine *Engine
}

func (b engineSlotBackend) baseContext() context.Context {
	return b.engine.baseContext()
}

func (b engineSlotBackend) dialMediaOnly(ctx context.Context, dcID int) (telegram.CloseInvoker, error) {
	return b.engine.client.MediaOnly(ctx, dcID, 1)
}

func (b engineSlotBackend) dialRegular(ctx context.Context, dcID int) (telegram.CloseInvoker, error) {
	return b.engine.client.DC(ctx, dcID, 1)
}

func (b engineSlotBackend) uploadGetFile(ctx context.Context, inv telegram.CloseInvoker, req *tg.UploadGetFileRequest) (tg.UploadFileClass, error) {
	return tg.NewClient(inv).UploadGetFile(ctx, req)
}

func (b engineSlotBackend) warmHandshake(ctx context.Context, inv telegram.CloseInvoker) error {
	_, err := tg.NewClient(inv).HelpGetConfig(ctx)
	return err
}

// managedDCPool manages up to filePoolMaxSlots independent single-connection CloseInvokers
// per DC. Warming each slot on a detached handshake context prevents gotd/pool's acquire(ctx)
// premature-cancel slot leak and allows instant eviction/recreation of dead connections.
type managedDCPool struct {
	backend            dcSlotBackend
	dcID               int
	mediaProbeTimeout  time.Duration
	slotDialTimeout    time.Duration
	chunkInvokeTimeout time.Duration
	preferMedia        atomic.Bool
	readyOnce          atomic.Bool
	primaryFastHits    atomic.Uint64
	slotDials          atomic.Uint64
	dialFallbacks      atomic.Uint64
	slotEvictions      atomic.Uint64

	mu        sync.Mutex
	closed    bool
	allocated int
	allInvs   map[telegram.CloseInvoker]struct{}
	slots     chan *dcConnSlot
}

func newManagedDCPool(e *Engine, dcID int, preferMedia bool) *managedDCPool {
	return newManagedDCPoolWithBackend(engineSlotBackend{engine: e}, dcID, preferMedia)
}

func newManagedDCPoolWithBackend(backend dcSlotBackend, dcID int, preferMedia bool) *managedDCPool {
	p := &managedDCPool{
		backend:            backend,
		dcID:               dcID,
		mediaProbeTimeout:  fileMediaProbeTimeout,
		slotDialTimeout:    fileSlotDialTimeout,
		chunkInvokeTimeout: fileChunkInvokeTimeout,
		allInvs:            make(map[telegram.CloseInvoker]struct{}, filePoolMaxSlots),
		slots:              make(chan *dcConnSlot, filePoolMaxSlots),
	}
	p.preferMedia.Store(preferMedia)
	return p
}

func (p *managedDCPool) closeAll() {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.closed = true
	invs := make([]telegram.CloseInvoker, 0, len(p.allInvs))
	for inv := range p.allInvs {
		invs = append(invs, inv)
	}
	p.allInvs = nil
	p.mu.Unlock()

	for {
		select {
		case <-p.slots:
		default:
			for _, inv := range invs {
				_ = inv.Close()
			}
			return
		}
	}
}

func (p *managedDCPool) releaseSlot(slot *dcConnSlot) {
	if slot == nil {
		return
	}
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		_ = slot.inv.Close()
		return
	}
	p.mu.Unlock()

	select {
	case p.slots <- slot:
	default:
		p.discardSlot(slot)
	}
}

func roundPoolMs(d time.Duration) float64 {
	if d <= 0 {
		return 0
	}
	return math.Round(float64(d.Microseconds())/100.0) / 10.0
}

func (p *managedDCPool) discardSlot(slot *dcConnSlot) {
	if slot == nil {
		return
	}
	p.slotEvictions.Add(1)
	p.mu.Lock()
	if p.allInvs != nil {
		delete(p.allInvs, slot.inv)
	}
	if p.allocated > 0 {
		p.allocated--
	}
	p.mu.Unlock()
	_ = slot.inv.Close()
}

func (p *managedDCPool) reserveAllocation() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed || p.allocated >= filePoolMaxSlots {
		return false
	}
	p.allocated++
	return true
}

func (p *managedDCPool) cancelReservation() {
	p.mu.Lock()
	if p.allocated > 0 {
		p.allocated--
	}
	p.mu.Unlock()
}

func (p *managedDCPool) registerInvoker(inv telegram.CloseInvoker) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return false
	}
	p.allInvs[inv] = struct{}{}
	return true
}

// dialAndInvokeOne warms a brand-new 1-connection pool using a detached dial context so
// short-lived caller cancellations never poison gotd's internal pool.DC.acquire handshake.
func (p *managedDCPool) dialAndInvokeOne(req *tg.UploadGetFileRequest) (*dcConnSlot, tg.UploadFileClass, float64, float64, string, error) {
	baseCtx := p.backend.baseContext()
	if baseCtx.Err() != nil {
		return nil, nil, 0, 0, "", baseCtx.Err()
	}

	var totalDial time.Duration
	if p.preferMedia.Load() {
		p.slotDials.Add(1)
		tDial := time.Now()
		mCtx, mCancel := context.WithTimeout(baseCtx, p.mediaProbeTimeout)
		inv, err := p.backend.dialMediaOnly(mCtx, p.dcID)
		totalDial += time.Since(tDial)
		if err == nil {
			tRPC := time.Now()
			resp, ierr := p.backend.uploadGetFile(mCtx, inv, req)
			rpcDur := time.Since(tRPC)
			mCancel()
			if ierr == nil {
				if !p.registerInvoker(inv) {
					_ = inv.Close()
					return nil, nil, roundPoolMs(totalDial), roundPoolMs(rpcDur), "dial_media", context.Canceled
				}
				p.readyOnce.Store(true)
				return &dcConnSlot{inv: inv, mediaOnly: true}, resp, roundPoolMs(totalDial), roundPoolMs(rpcDur), "dial_media", nil
			}
			_ = inv.Close()
			if rpcErr, ok := tgerr.As(ierr); ok && rpcErr != nil {
				// Protocol RPC error (e.g. FILE_REFERENCE_EXPIRED / FILE_MIGRATE): media-only transport itself works!
				return nil, nil, roundPoolMs(totalDial), roundPoolMs(rpcDur), "dial_media", ierr
			}
			err = ierr
		} else {
			mCancel()
		}
		if p.preferMedia.CompareAndSwap(true, false) {
			p.dialFallbacks.Add(1)
			log.Printf("[tg] DC %d media-only 通道不可达 (%v)，自动回退至常规 DC 通道", p.dcID, err)
			diag.RecordEvent(diag.Event{
				Kind:   "dc_conn",
				Level:  "info",
				DCID:   p.dcID,
				Detail: "media-only 通道连接超时，已自动切换至常规 DC 多连接池",
			})
		}
	}

	p.slotDials.Add(1)
	tDial := time.Now()
	dCtx, dCancel := context.WithTimeout(baseCtx, p.slotDialTimeout)
	defer dCancel()
	inv, err := p.backend.dialRegular(dCtx, p.dcID)
	totalDial += time.Since(tDial)
	if err != nil {
		return nil, nil, roundPoolMs(totalDial), 0, "dial_regular", err
	}
	tRPC := time.Now()
	resp, err := p.backend.uploadGetFile(dCtx, inv, req)
	rpcDur := time.Since(tRPC)
	if err != nil {
		_ = inv.Close()
		return nil, nil, roundPoolMs(totalDial), roundPoolMs(rpcDur), "dial_regular", err
	}
	if !p.registerInvoker(inv) {
		_ = inv.Close()
		return nil, nil, roundPoolMs(totalDial), roundPoolMs(rpcDur), "dial_regular", context.Canceled
	}
	p.readyOnce.Store(true)
	return &dcConnSlot{inv: inv, mediaOnly: false}, resp, roundPoolMs(totalDial), roundPoolMs(rpcDur), "dial_regular", nil
}

func (p *managedDCPool) warmBackgroundSlot() {
	if !p.reserveAllocation() {
		return
	}
	go func() {
		baseCtx := p.backend.baseContext()
		if baseCtx.Err() != nil {
			p.cancelReservation()
			return
		}
		p.slotDials.Add(1)
		dCtx, dCancel := context.WithTimeout(baseCtx, p.slotDialTimeout)
		defer dCancel()

		inv, err := p.backend.dialRegular(dCtx, p.dcID)
		if err != nil {
			p.cancelReservation()
			return
		}
		// Issue a lightweight help.getConfig to force TCP + MTProto handshake completion
		// on this dedicated connection before depositing it into p.slots.
		if err := p.backend.warmHandshake(dCtx, inv); err != nil {
			_ = inv.Close()
			p.cancelReservation()
			return
		}
		if !p.registerInvoker(inv) {
			_ = inv.Close()
			p.cancelReservation()
			return
		}
		p.readyOnce.Store(true)
		p.releaseSlot(&dcConnSlot{inv: inv, mediaOnly: false})
	}()
}

func isHealthyRPCError(err error) bool {
	if err == nil {
		return true
	}
	if tgerr.Is(err, "FILE_REFERENCE_EXPIRED") || tgerr.Is(err, "FILE_REFERENCE_INVALID") {
		return true
	}
	if _, ok := tgerr.AsType(err, "FILE_MIGRATE"); ok {
		return true
	}
	if _, ok := tgerr.AsType(err, "FLOOD_WAIT"); ok {
		return true
	}
	return false
}

func (p *managedDCPool) invokeSlot(ctx context.Context, slot *dcConnSlot, req *tg.UploadGetFileRequest) (tg.UploadFileClass, error) {
	rpcCtx, cancel := context.WithTimeout(ctx, p.chunkInvokeTimeout)
	defer cancel()

	route := "regular_slot"
	if slot.mediaOnly {
		route = "media_slot"
	}
	tRPC := time.Now()
	var resp tg.UploadFileClass
	err := withRPCRetry(rpcCtx, func() error {
		var gerr error
		resp, gerr = p.backend.uploadGetFile(rpcCtx, slot.inv, req)
		return gerr
	})
	if tr := diag.ChunkTraceFromContext(ctx); tr != nil {
		tr.RPCMs = roundPoolMs(time.Since(tRPC))
		tr.Route = route
	}
	if err == nil {
		p.releaseSlot(slot)
		return resp, nil
	}
	// If the caller simply canceled (e.g. video seek), the already-warm connection released cleanly in gotd.
	if ctx.Err() != nil || isHealthyRPCError(err) {
		p.releaseSlot(slot)
		return nil, err
	}
	// Transport / timeout / acquire error: close & discard this slot so it never poisons subsequent chunks.
	if slot.mediaOnly && p.preferMedia.CompareAndSwap(true, false) {
		p.dialFallbacks.Add(1)
		log.Printf("[tg] DC %d media-only 连接异常 (%v)，回退至常规 DC 通道", p.dcID, err)
	}
	p.discardSlot(slot)
	return nil, err
}

func (p *managedDCPool) snapshot() diag.DCPoolSnapshot {
	p.mu.Lock()
	allocated := p.allocated
	free := len(p.slots)
	p.mu.Unlock()
	inUse := allocated - free
	if inUse < 0 {
		inUse = 0
	}
	mode := "regular"
	if p.preferMedia.Load() {
		mode = "media_only"
	}
	return diag.DCPoolSnapshot{
		DCID:            p.dcID,
		Mode:            mode,
		MaxSlots:        filePoolMaxSlots,
		AllocatedSlots:  allocated,
		FreeSlots:       free,
		InUseSlots:      inUse,
		PrimaryFastHits: p.primaryFastHits.Load(),
		SlotDials:       p.slotDials.Load(),
		DialFallbacks:   p.dialFallbacks.Load(),
		SlotEvictions:   p.slotEvictions.Load(),
	}
}

func (e *Engine) SnapshotFilePools() []diag.DCPoolSnapshot {
	e.filePoolMu.Lock()
	pools := make([]*managedDCPool, 0, len(e.filePools))
	for _, p := range e.filePools {
		pools = append(pools, p)
	}
	e.filePoolMu.Unlock()
	if len(pools) == 0 {
		return nil
	}
	out := make([]diag.DCPoolSnapshot, 0, len(pools))
	for _, p := range pools {
		out = append(out, p.snapshot())
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].DCID < out[j].DCID
	})
	return out
}

func (e *Engine) getOrCreateFilePool(dcID int) *managedDCPool {
	e.filePoolMu.Lock()
	defer e.filePoolMu.Unlock()
	if e.filePools == nil {
		e.filePools = make(map[int]*managedDCPool)
	}
	if existing, ok := e.filePools[dcID]; ok {
		return existing
	}
	// Behind local HTTP/SOCKS proxies, media-only IPs commonly fail or stall; connect directly
	// to regular DC endpoints when a proxy is active, and probe media-only on direct links.
	preferMedia := !e.usingProxy
	created := newManagedDCPool(e, dcID, preferMedia)
	e.filePools[dcID] = created
	return created
}

func (e *Engine) closeFilePools() {
	e.filePoolMu.Lock()
	pools := e.filePools
	e.filePools = nil
	e.filePoolMu.Unlock()
	for _, p := range pools {
		p.closeAll()
	}
}

func (e *Engine) isHomeDC(dcID int) bool {
	if e.client == nil || dcID <= 0 {
		return false
	}
	thisDC := e.client.Config().ThisDC
	return thisDC > 0 && thisDC == dcID
}

func (e *Engine) invokeUploadGetFile(ctx context.Context, dcID int, req *tg.UploadGetFileRequest) (tg.UploadFileClass, int, error) {
	curDC := dcID
	if curDC <= 0 && e.client != nil {
		curDC = e.client.Config().ThisDC
	}
	if curDC <= 0 {
		curDC = 2
	}

	for hop := 0; ; hop++ {
		resp, err := e.invokeUploadGetFileSingleDC(ctx, curDC, req)
		if err == nil {
			return resp, curDC, nil
		}
		if rpcErr, ok := tgerr.AsType(err, "FILE_MIGRATE"); ok && hop < fileMaxMigrateHops && rpcErr.Argument > 0 && rpcErr.Argument != curDC {
			curDC = rpcErr.Argument
			continue
		}
		return nil, curDC, err
	}
}

func (e *Engine) invokeUploadGetFileSingleDC(ctx context.Context, dcID int, req *tg.UploadGetFileRequest) (tg.UploadFileClass, error) {
	p := e.getOrCreateFilePool(dcID)

	// Zero-wait cold-start fast-path on Home DC when no warm dedicated slot is free yet.
	var primaryFast func(context.Context, *tg.UploadGetFileRequest) (tg.UploadFileClass, bool, error)
	if e.isHomeDC(dcID) {
		primaryFast = func(callCtx context.Context, r *tg.UploadGetFileRequest) (tg.UploadFileClass, bool, error) {
			for i := 0; i < 2; i++ {
				p.warmBackgroundSlot()
			}
			select {
			case e.primaryFastSem <- struct{}{}:
				tRPC := time.Now()
				rpcCtx, cancel := context.WithTimeout(callCtx, p.chunkInvokeTimeout)
				var resp tg.UploadFileClass
				err := withRPCRetry(rpcCtx, func() error {
					var gerr error
					resp, gerr = e.API().UploadGetFile(rpcCtx, r)
					return gerr
				})
				cancel()
				<-e.primaryFastSem
				if migErr, ok := tgerr.AsType(err, "FILE_MIGRATE"); ok && migErr.Argument == dcID {
					// Primary session was not actually on dcID; fall through to dedicated dcID pool.
					return nil, false, nil
				}
				p.primaryFastHits.Add(1)
				if tr := diag.ChunkTraceFromContext(callCtx); tr != nil {
					tr.RPCMs = roundPoolMs(time.Since(tRPC))
					tr.Route = "primary_fast"
				}
				return resp, true, err
			default:
				return nil, false, nil
			}
		}
	}
	return p.invoke(ctx, req, primaryFast)
}

func (p *managedDCPool) invoke(
	ctx context.Context,
	req *tg.UploadGetFileRequest,
	primaryFast func(context.Context, *tg.UploadGetFileRequest) (tg.UploadFileClass, bool, error),
) (tg.UploadFileClass, error) {
	// 1. Immediate warm slot available?
	select {
	case slot := <-p.slots:
		resp, err := p.invokeSlot(ctx, slot, req)
		if err == nil || ctx.Err() != nil || isHealthyRPCError(err) {
			return resp, err
		}
		// Slot died mid-flight; fall through to retry once on another slot or primary fast-path.
	default:
	}

	// 2. Zero-wait cold-start fast-path on Home DC: serve initial moov/head chunks immediately
	// over the already-connected primary session while warming dedicated parallel connections in background.
	if primaryFast != nil {
		if resp, used, err := primaryFast(ctx, req); used {
			if err == nil || ctx.Err() != nil || isHealthyRPCError(err) {
				return resp, err
			}
		}
	}

	// 3. Allocate & dial a dedicated slot on a detached handshake context so caller cancellation never leaks slots.
	if p.reserveAllocation() {
		type dialRes struct {
			resp   tg.UploadFileClass
			dialMs float64
			rpcMs  float64
			route  string
			err    error
		}
		tStart := time.Now()
		resCh := make(chan dialRes, 1)
		go func() {
			slot, resp, dialMs, rpcMs, route, err := p.dialAndInvokeOne(req)
			if err != nil {
				p.cancelReservation()
				resCh <- dialRes{dialMs: dialMs, rpcMs: rpcMs, route: route, err: err}
				return
			}
			p.releaseSlot(slot)
			resCh <- dialRes{resp: resp, dialMs: dialMs, rpcMs: rpcMs, route: route}
		}()

		select {
		case r := <-resCh:
			if tr := diag.ChunkTraceFromContext(ctx); tr != nil {
				tr.DialMs = r.dialMs
				tr.RPCMs = r.rpcMs
				tr.Route = r.route
			}
			if r.err == nil || ctx.Err() != nil || isHealthyRPCError(r.err) {
				return r.resp, r.err
			}
		case <-ctx.Done():
			if tr := diag.ChunkTraceFromContext(ctx); tr != nil {
				tr.DialMs = roundPoolMs(time.Since(tStart))
				tr.Route = "dial_canceled"
			}
			return nil, ctx.Err()
		}
	}

	// 4. All 4 dedicated slots are currently active (or dialing); wait for the next freed warm slot.
	tWait := time.Now()
	select {
	case slot := <-p.slots:
		if tr := diag.ChunkTraceFromContext(ctx); tr != nil {
			tr.SlotWaitMs = roundPoolMs(time.Since(tWait))
		}
		return p.invokeSlot(ctx, slot, req)
	case <-ctx.Done():
		if tr := diag.ChunkTraceFromContext(ctx); tr != nil {
			tr.SlotWaitMs = roundPoolMs(time.Since(tWait))
			tr.Route = "slot_wait_timeout"
		}
		return nil, ctx.Err()
	}
}
