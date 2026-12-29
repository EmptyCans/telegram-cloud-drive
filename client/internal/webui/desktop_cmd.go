package webui

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/innboom/telegram-cloud-drive/client/internal/diag"
	"github.com/innboom/telegram-cloud-drive/client/internal/sysopen"
)

const maxPendingDesktopCmds = 16

// SetDesktopFocusHook registers a callback invoked whenever an IPC deep-link
// or focus command arrives so the host desktop window can be restored & focused.
func (s *Server) SetDesktopFocusHook(fn func()) {
	s.cmdMu.Lock()
	s.desktopFocusFn = fn
	s.cmdMu.Unlock()
}

// CloseDesktopEvents terminates any active SSE streams and background media workers immediately on shutdown.
func (s *Server) CloseDesktopEvents() {
	s.cmdMu.Lock()
	if s.cmdClosed {
		s.cmdMu.Unlock()
		return
	}
	s.cmdClosed = true
	for ch := range s.cmdSubs {
		close(ch)
		delete(s.cmdSubs, ch)
	}
	s.cmdMu.Unlock()

	s.spriteMu.Lock()
	for k, cancel := range s.spriteFlights {
		cancel()
		delete(s.spriteFlights, k)
	}
	s.spriteMu.Unlock()
	diag.Shutdown()
}

// DispatchDesktopCommand delivers a desktop UI command immediately to all
// connected SSE WebView clients, or buffers it until the WebView connects.
func (s *Server) DispatchDesktopCommand(cmd sysopen.DesktopCommand) {
	cmd.Action = strings.ToLower(strings.TrimSpace(cmd.Action))
	if cmd.Action == "" || cmd.Action == "focus" {
		return
	}

	s.cmdMu.Lock()
	if s.cmdClosed {
		s.cmdMu.Unlock()
		return
	}
	delivered := false
	for ch := range s.cmdSubs {
		select {
		case ch <- cmd:
			delivered = true
		default:
			// Slow subscriber: drop oldest slot if full and push newest.
			select {
			case <-ch:
			default:
			}
			select {
			case ch <- cmd:
				delivered = true
			default:
			}
		}
	}
	if !delivered {
		if len(s.pendingCmds) >= maxPendingDesktopCmds {
			s.pendingCmds = s.pendingCmds[1:]
		}
		s.pendingCmds = append(s.pendingCmds, cmd)
	}
	s.cmdMu.Unlock()
}

func (s *Server) handleDesktopCommand(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	if s.internalToken != "" && !s.validDesktopAuth(r) {
		writeErr(w, http.StatusForbidden, "invalid desktop auth token")
		return
	}
	var cmd sysopen.DesktopCommand
	if err := json.NewDecoder(io.LimitReader(r.Body, 8192)).Decode(&cmd); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid desktop command payload")
		return
	}
	cmd.Action = strings.ToLower(strings.TrimSpace(cmd.Action))
	if cmd.Action == "" {
		cmd.Action = "focus"
	}
	switch cmd.Action {
	case "focus", "settings", "sync":
	case "open":
		if strings.TrimSpace(cmd.ID) == "" {
			writeErr(w, http.StatusBadRequest, "missing entry id")
			return
		}
	default:
		writeErr(w, http.StatusBadRequest, "unsupported action")
		return
	}

	s.cmdMu.Lock()
	focusFn := s.desktopFocusFn
	s.cmdMu.Unlock()
	if focusFn != nil {
		// Run async so HTTP response returns immediately without blocking on UI thread.
		go focusFn()
	}

	if cmd.Action != "focus" {
		log.Printf("[desktop] 收到外部指令: action=%s id=%s", cmd.Action, cmd.ID)
		s.DispatchDesktopCommand(cmd)
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleDesktopEvents(mode HandlerMode) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if mode != ModeInternal || !s.desktopApp {
			writeErr(w, http.StatusForbidden, "仅允许桌面客户端内部监听事件流")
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

		w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache, no-store")
		w.Header().Set("Connection", "keep-alive")
		w.Header().Set("X-Accel-Buffering", "no")
		w.WriteHeader(http.StatusOK)

		ch := make(chan sysopen.DesktopCommand, 16)
		s.cmdMu.Lock()
		if s.cmdClosed {
			s.cmdMu.Unlock()
			return
		}
		if s.cmdSubs == nil {
			s.cmdSubs = make(map[chan sysopen.DesktopCommand]struct{})
		}
		s.cmdSubs[ch] = struct{}{}
		queued := s.pendingCmds
		s.pendingCmds = nil
		s.cmdMu.Unlock()

		defer func() {
			s.cmdMu.Lock()
			delete(s.cmdSubs, ch)
			s.cmdMu.Unlock()
		}()

		sendEvent := func(cmd sysopen.DesktopCommand) bool {
			raw, err := json.Marshal(cmd)
			if err != nil {
				return true
			}
			if _, err := fmt.Fprintf(w, "event: command\ndata: %s\n\n", raw); err != nil {
				return false
			}
			flusher.Flush()
			return true
		}

		// Initial comment ensures WebView2 EventSource fires `open` immediately.
		if _, err := io.WriteString(w, ": connected\n\n"); err != nil {
			return
		}
		flusher.Flush()

		for _, cmd := range queued {
			if !sendEvent(cmd) {
				return
			}
		}

		ticker := time.NewTicker(25 * time.Second)
		defer ticker.Stop()

		for {
			select {
			case <-r.Context().Done():
				return
			case cmd, ok := <-ch:
				if !ok || !sendEvent(cmd) {
					return
				}
			case <-ticker.C:
				if _, err := io.WriteString(w, ": ping\n\n"); err != nil {
					return
				}
				flusher.Flush()
			}
		}
	}
}

// waitForMTProtoReady waits briefly while MTProto is still connecting on cold
// start so immediate deep-link video/image previews do not fail with 503.
func (s *Server) waitForMTProtoReady(ctx context.Context, snap runtimeSnapshot) runtimeSnapshot {
	if snap.media != nil || s.ctrl == nil {
		return snap
	}
	if s.ctrl.RuntimeStatus().MTProtoState != "connecting" {
		return snap
	}
	deadline := time.NewTimer(15 * time.Second)
	defer deadline.Stop()
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return s.snapshot()
		case <-deadline.C:
			return s.snapshot()
		case <-ticker.C:
			cur := s.snapshot()
			if cur.media != nil {
				return cur
			}
			if s.ctrl.RuntimeStatus().MTProtoState != "connecting" {
				return cur
			}
		}
	}
}
