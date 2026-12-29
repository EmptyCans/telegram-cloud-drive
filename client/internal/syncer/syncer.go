package syncer

import (
	"context"
	"fmt"
	"log"
	"sync"
	"time"

	"github.com/innboom/telegram-cloud-drive/client/internal/cloud"
	"github.com/innboom/telegram-cloud-drive/client/internal/store"
)

type Result struct {
	Pages       int
	AppliedRows int
	HeadSeq     int64
	LastSeq     int64
	Elapsed     time.Duration
}

type Syncer struct {
	cloud    *cloud.Client
	store    *store.Store
	pageSize int
	mu       sync.Mutex

	trigMu    sync.Mutex
	trigTimer *time.Timer
}

func New(cloudClient *cloud.Client, st *store.Store, pageSize int) *Syncer {
	if pageSize <= 0 || pageSize > 1000 {
		pageSize = 500
	}
	return &Syncer{
		cloud:    cloudClient,
		store:    st,
		pageSize: pageSize,
	}
}

func (s *Syncer) SyncOnce(ctx context.Context) (Result, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.syncLocked(ctx)
}

func (s *Syncer) FullResync(ctx context.Context) (Result, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.store.ResetSyncState(ctx); err != nil {
		return Result{}, fmt.Errorf("reset sync state: %w", err)
	}
	return s.syncLocked(ctx)
}

func (s *Syncer) ResetState(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.store.ResetSyncState(ctx)
}

func (s *Syncer) syncLocked(ctx context.Context) (Result, error) {
	start := time.Now()
	st, err := s.store.GetSyncState(ctx)
	if err != nil {
		return Result{}, fmt.Errorf("read sync state: %w", err)
	}
	seq, id := st.LastSeq, st.LastID
	res := Result{LastSeq: seq, HeadSeq: st.HeadSeq}

	for {
		page, err := s.cloud.Sync(ctx, seq, id, s.pageSize)
		if err != nil {
			return res, err
		}
		// Detect remote database reset (head_seq rolled back below local cursor).
		if page.HeadSeq < seq {
			if err := s.store.ResetSyncState(ctx); err != nil {
				return res, fmt.Errorf("reset stale local mirror: %w", err)
			}
			seq, id = 0, ""
			continue
		}
		if page.NextSeq < seq || (page.HasMore && page.NextSeq == seq && page.NextID <= id) {
			return res, fmt.Errorf("sync cursor failed to advance from seq=%d id=%q to next_seq=%d next_id=%q", seq, id, page.NextSeq, page.NextID)
		}
		syncedAt := page.ServerTime
		if syncedAt == "" {
			syncedAt = time.Now().UTC().Format(time.RFC3339Nano)
		}
		if err := s.store.ApplySyncBatch(ctx, page.Entries, page.NextSeq, page.NextID, page.HeadSeq, syncedAt); err != nil {
			return res, fmt.Errorf("apply sync batch: %w", err)
		}
		res.Pages++
		res.AppliedRows += len(page.Entries)
		res.HeadSeq = page.HeadSeq
		res.LastSeq = page.NextSeq
		seq, id = page.NextSeq, page.NextID
		if !page.HasMore {
			break
		}
	}
	res.Elapsed = time.Since(start)
	return res, nil
}

func (s *Syncer) TriggerDebounced(ctx context.Context, delay time.Duration, reason string) {
	if delay <= 0 {
		delay = 1500 * time.Millisecond
	}
	s.trigMu.Lock()
	defer s.trigMu.Unlock()
	if s.trigTimer != nil {
		s.trigTimer.Stop()
	}
	s.trigTimer = time.AfterFunc(delay, func() {
		if ctx.Err() != nil {
			return
		}
		res, err := s.SyncOnce(ctx)
		if err != nil {
			if ctx.Err() == nil {
				log.Printf("[sync] 事件触发同步失败 (%s): %v", reason, err)
			}
			return
		}
		if res.AppliedRows > 0 {
			log.Printf("[sync] 收到频道事件 (%s)，已实时同步 %d 条变更 (seq=%d, 耗时 %s)",
				reason, res.AppliedRows, res.LastSeq, res.Elapsed.Round(time.Millisecond))
		}
	})
}

func (s *Syncer) StartBackground(ctx context.Context, interval time.Duration) {
	if interval < 5*time.Second {
		interval = 30 * time.Second
	}
	go func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				res, err := s.SyncOnce(ctx)
				if err != nil {
					if ctx.Err() == nil {
						log.Printf("[sync] 增量同步失败: %v", err)
					}
					continue
				}
				if res.AppliedRows > 0 {
					log.Printf("[sync] 已同步 %d 条变更 (seq=%d, 耗时 %s)", res.AppliedRows, res.LastSeq, res.Elapsed.Round(time.Millisecond))
				}
			}
		}
	}()
}
