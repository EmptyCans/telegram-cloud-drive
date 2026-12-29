package webui

import (
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"strings"
	"time"

	"github.com/innboom/telegram-cloud-drive/client/internal/diag"
	"github.com/innboom/telegram-cloud-drive/client/internal/mediameta"
	"github.com/innboom/telegram-cloud-drive/client/internal/tg"
)

func (s *Server) handleDiagSnapshot(mode HandlerMode) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.allowLocalAdmin(mode, r) {
			writeErr(w, http.StatusForbidden, "仅允许本机访问诊断接口")
			return
		}
		if r.Method != http.MethodGet {
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		snap := s.snapshot()
		s.syncDiagGauges()
		out := diag.Global().GetSnapshot()
		writeJSON(w, http.StatusOK, map[string]any{
			"snapshot":    out,
			"environment": s.buildDiagEnvironment(snap),
			"transfers":   s.snapshotActiveTransfers(),
		})
	}
}

func (s *Server) handleDiagStream(mode HandlerMode) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.allowLocalAdmin(mode, r) {
			writeErr(w, http.StatusForbidden, "仅允许本机监听诊断事件流")
			return
		}
		if r.Method != http.MethodGet {
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		flusher, ok := w.(http.Flusher)
		if !ok {
			writeErr(w, http.StatusInternalServerError, "streaming unsupported")
			return
		}
		if !diag.Enabled() {
			writeErr(w, http.StatusConflict, "诊断模式未开启")
			return
		}

		w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache, no-store")
		w.Header().Set("Connection", "keep-alive")
		w.Header().Set("X-Accel-Buffering", "no")
		w.WriteHeader(http.StatusOK)

		s.syncDiagGauges()
		initPayload, _ := json.Marshal(map[string]any{
			"snapshot":    diag.Global().GetSnapshot(),
			"environment": s.buildDiagEnvironment(s.snapshot()),
			"transfers":   s.snapshotActiveTransfers(),
		})
		if _, err := fmt.Fprintf(w, "event: init\ndata: %s\n\n", initPayload); err != nil {
			return
		}
		flusher.Flush()

		subCh, unsub := diag.Global().Subscribe()
		defer unsub()

		for {
			select {
			case <-r.Context().Done():
				return
			case frame, open := <-subCh:
				if !open {
					return
				}
				s.syncDiagGauges()
				frame.Gauges.ActiveStreams = s.activeStreams.Load()
				frame.Gauges.BackfillQueue = diag.Global().BackfillQueue.Load()
				raw, err := json.Marshal(map[string]any{
					"tick":      frame,
					"transfers": s.snapshotActiveTransfers(),
				})
				if err != nil {
					continue
				}
				if _, err := fmt.Fprintf(w, "event: tick\ndata: %s\n\n", raw); err != nil {
					return
				}
				flusher.Flush()
			}
		}
	}
}

func (s *Server) handleDiagToggle(mode HandlerMode) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.allowLocalAdmin(mode, r) {
			writeErr(w, http.StatusForbidden, "仅允许本机切换诊断模式")
			return
		}
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		var body struct {
			Enabled bool `json:"enabled"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil {
			writeErr(w, http.StatusBadRequest, "参数无效")
			return
		}
		snap := s.snapshot()
		if snap.cfg == nil {
			writeErr(w, http.StatusServiceUnavailable, "配置尚未就绪")
			return
		}
		next := snap.cfg.Clone()
		next.Desktop.DiagnosticsEnabled = body.Enabled
		next.Normalize()

		if s.ctrl != nil {
			if _, err := s.ctrl.UpdateConfig(r.Context(), next); err != nil {
				writeErr(w, http.StatusBadRequest, err.Error())
				return
			}
		} else {
			if next.ConfigPath != "" {
				_ = next.Save()
			}
			s.UpdateRuntime(next, snap.cloud, snap.syncer, snap.media)
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":      true,
			"enabled": diag.Enabled(),
		})
	}
}

func (s *Server) handleDiagClear(mode HandlerMode) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.allowLocalAdmin(mode, r) {
			writeErr(w, http.StatusForbidden, "仅允许本机清理诊断日志")
			return
		}
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		diag.Global().ClearAll()
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	}
}

func (s *Server) handleDiagExport(mode HandlerMode) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.allowLocalAdmin(mode, r) {
			writeErr(w, http.StatusForbidden, "仅允许本机导出诊断数据")
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		anonymize := r.URL.Query().Get("anonymize") != "0"
		var browserSection map[string]any
		if r.Method == http.MethodPost && r.Body != nil {
			_ = json.NewDecoder(io.LimitReader(r.Body, 2*miBBytes)).Decode(&browserSection)
		}
		snap := s.snapshot()
		s.syncDiagGauges()
		envInfo := s.buildDiagEnvironment(snap)
		if len(browserSection) > 0 {
			envInfo["browser_context"] = browserSection
		}
		bundle := diag.Global().BuildExportBundle(anonymize, envInfo)

		fileName := fmt.Sprintf("tcd-diagnostics-local-%s.json", time.Now().Format("20060102-150405"))
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, fileName))
		enc := json.NewEncoder(w)
		enc.SetIndent("", "  ")
		_ = enc.Encode(bundle)
	}
}

type clientDiagEventPayload struct {
	Ts     int64            `json:"ts"`
	Kind   string           `json:"kind"`
	Level  string           `json:"level"`
	Action string           `json:"action"`
	ID     string           `json:"entry_id"`
	Name   string           `json:"name"`
	Size   int64            `json:"size"`
	Offset int64            `json:"offset"`
	DurMs  float64          `json:"dur_ms"`
	TTFBMs float64          `json:"ttfb_ms"`
	DCID   int              `json:"dc_id"`
	Detail string           `json:"detail"`
	Phases []diag.PhaseSpan `json:"phases"`
}

func (s *Server) handleDiagClientEvents(mode HandlerMode) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.allowLocalAdmin(mode, r) {
			writeErr(w, http.StatusForbidden, "仅允许本机上报播放器诊断事件")
			return
		}
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		if !diag.Enabled() {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		var body struct {
			Events []clientDiagEventPayload `json:"events"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 32*1024)).Decode(&body); err != nil {
			writeErr(w, http.StatusBadRequest, "invalid client event payload")
			return
		}
		limit := min(16, len(body.Events))
		accepted := 0
		for i := 0; i < limit; i++ {
			ev := body.Events[i]
			lvl := "info"
			switch ev.Level {
			case "warn", "error":
				lvl = ev.Level
			}
			kind := "player"
			switch ev.Kind {
			case "image", "thumb", "player":
				kind = ev.Kind
			}
			action := strings.TrimSpace(ev.Action)
			if action == "" {
				action = kind
			}
			if len(action) > 32 {
				action = action[:32]
			}
			var phases []diag.PhaseSpan
			for j := 0; j < min(6, len(ev.Phases)); j++ {
				p := ev.Phases[j]
				if p.Name == "" || p.DurMs < 0 {
					continue
				}
				phases = append(phases, diag.PhaseSpan{
					Name:  p.Name,
					DurMs: math.Round(p.DurMs*10) / 10,
					Meta:  diag.ScrubSensitiveText(p.Meta),
				})
			}
			diag.RecordEvent(diag.Event{
				Ts:      ev.Ts,
				Kind:    kind,
				Level:   lvl,
				Origin:  kind,
				EntryID: strings.TrimSpace(ev.ID),
				Name:    strings.TrimSpace(ev.Name),
				Method:  action,
				Size:    max(int64(0), ev.Size),
				Offset:  max(int64(0), ev.Offset),
				DurMs:   max(0, math.Round(ev.DurMs*10)/10),
				TTFBMs:  max(0, math.Round(ev.TTFBMs*10)/10),
				DCID:    max(0, ev.DCID),
				Source:  "browser",
				Detail:  ev.Detail,
				Phases:  phases,
			})
			accepted++
		}
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "accepted": accepted})
	}
}

func (s *Server) syncDiagGauges() {
	if !diag.Enabled() {
		return
	}
	g := diag.Global()
	g.ActiveStreams.Store(s.activeStreams.Load())

	s.backfillMu.Lock()
	bfLen := len(s.backfillQueue)
	s.backfillMu.Unlock()
	g.BackfillQueue.Store(int32(bfLen))

	s.spriteMu.Lock()
	spLen := len(s.spriteFlights)
	s.spriteMu.Unlock()
	g.ActiveSprites.Store(int32(spLen))

	s.thumbMu.Lock()
	thLen := len(s.thumbFlights)
	s.thumbMu.Unlock()
	g.ActiveThumbs.Store(int32(thLen))
}

func (s *Server) snapshotActiveTransfers() []TransferState {
	s.txMu.RLock()
	defer s.txMu.RUnlock()
	if len(s.transfers) == 0 {
		return []TransferState{}
	}
	out := make([]TransferState, 0, len(s.transfers))
	for _, t := range s.transfers {
		if t != nil {
			out = append(out, *t)
		}
	}
	return out
}

func (s *Server) buildDiagEnvironment(snap runtimeSnapshot) map[string]any {
	env := map[string]any{
		"desktop_app":   s.desktopApp,
		"mtproto_ready": snap.media != nil,
	}
	effFF, _, _, srcFF := mediameta.FFmpegStatus()
	env["ffmpeg_available"] = effFF != ""
	env["ffmpeg_source"] = srcFF
	if snap.cfg != nil {
		effProxy, proxySrc := tg.ResolveProxyURL(snap.cfg.Proxy.URL)
		proxyMode, _ := proxyModeFromURL(snap.cfg.Proxy.URL)
		env["proxy_mode"] = proxyMode
		env["proxy_source"] = proxySrc
		env["proxy_url"] = diag.RedactProxyURL(effProxy)
		env["proxy_cloud"] = snap.cfg.Proxy.CloudProxyEnabled()
		env["upload_threads"] = snap.cfg.Telegram.UploadThreads
		env["download_prefetch_mib"] = snap.cfg.Telegram.DownloadPrefetchMiB
		env["media_cache_max_mib"] = snap.cfg.Server.MediaCacheMaxMiB
		env["prefer_cloud_preview"] = snap.cfg.Server.PreferCloudPreview
		env["sync_interval_seconds"] = snap.cfg.Sync.IntervalSeconds
		rtStatus := s.runtimeStatus(snap)
		env["mtproto_state"] = rtStatus.MTProtoState
		if rtStatus.MTProtoError != "" {
			env["mtproto_error"] = diag.ScrubSensitiveText(rtStatus.MTProtoError)
		}
	}
	if snap.thumbCache != nil {
		tc, tb := snap.thumbCache.Stats()
		env["thumb_cache_files"] = tc
		env["thumb_cache_bytes"] = tb
	}
	if snap.mediaCache != nil {
		mc, mb := snap.mediaCache.Stats()
		env["media_cache_files"] = mc
		env["media_cache_bytes"] = mb
	}
	return env
}

func roundDiagMs(d time.Duration) float64 {
	if d <= 0 {
		return 0
	}
	return math.Round(float64(d.Microseconds())/100.0) / 10.0
}

func formatServerTimingPhases(phases []diag.PhaseSpan) string {
	if len(phases) == 0 {
		return ""
	}
	parts := make([]string, 0, len(phases))
	for _, p := range phases {
		if p.Name == "" {
			continue
		}
		item := fmt.Sprintf("%s;dur=%.1f", p.Name, p.DurMs)
		if p.Meta != "" {
			safe := strings.ReplaceAll(p.Meta, `"`, "")
			item += fmt.Sprintf(`;desc="%s"`, safe)
		}
		parts = append(parts, item)
	}
	return strings.Join(parts, ", ")
}
