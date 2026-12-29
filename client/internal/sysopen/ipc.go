package sysopen

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const ipcFileName = "desktop-ipc.json"

// DesktopCommand is sent from a second instance (or tray action) to the active
// desktop client so it can focus its window and navigate/preview immediately.
type DesktopCommand struct {
	Action string `json:"action"` // "open" | "focus" | "settings" | "sync"
	ID     string `json:"id,omitempty"`
	Folder string `json:"folder,omitempty"`
	Origin string `json:"origin,omitempty"`
}

// IPCInfo records the live loopback control endpoint of the running desktop app.
type IPCInfo struct {
	PID    int    `json:"pid"`
	Origin string `json:"origin"`
	Token  string `json:"token"`
}

func ipcFilePath(dataDir string) string {
	return filepath.Join(dataDir, ipcFileName)
}

func WriteIPCFile(dataDir string, info IPCInfo) error {
	if strings.TrimSpace(dataDir) == "" {
		return errors.New("empty data dir")
	}
	if err := os.MkdirAll(dataDir, 0o755); err != nil {
		return err
	}
	raw, err := json.Marshal(info)
	if err != nil {
		return err
	}
	target := ipcFilePath(dataDir)
	tmp := fmt.Sprintf("%s.%d.tmp", target, os.Getpid())
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, target); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func ReadIPCFile(dataDir string) (*IPCInfo, error) {
	if strings.TrimSpace(dataDir) == "" {
		return nil, os.ErrNotExist
	}
	raw, err := os.ReadFile(ipcFilePath(dataDir))
	if err != nil {
		return nil, err
	}
	var info IPCInfo
	if err := json.Unmarshal(raw, &info); err != nil {
		return nil, err
	}
	return &info, nil
}

func RemoveIPCFile(dataDir string, pid int) {
	if strings.TrimSpace(dataDir) == "" {
		return
	}
	info, err := ReadIPCFile(dataDir)
	if err != nil {
		return
	}
	if pid > 0 && info.PID != pid {
		return
	}
	_ = os.Remove(ipcFilePath(dataDir))
}

func isLoopbackOrigin(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Scheme != "http" || u.Host == "" {
		return false
	}
	host := u.Hostname()
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// SendCommandToRunning attempts to deliver cmd directly to an already running
// desktop instance over its authenticated loopback control endpoint.
// Returns (true, nil) only when the running instance acknowledged with HTTP 200.
func SendCommandToRunning(dataDir string, cmd DesktopCommand) (bool, error) {
	info, err := ReadIPCFile(dataDir)
	if err != nil {
		return false, err
	}
	if !isLoopbackOrigin(info.Origin) || strings.TrimSpace(info.Token) == "" {
		return false, errors.New("invalid desktop IPC info")
	}
	if info.PID > 0 && info.PID == os.Getpid() {
		return false, errors.New("ipc file points to current process")
	}
	if info.PID > 0 && !isProcessAlive(info.PID) {
		RemoveIPCFile(dataDir, info.PID)
		return false, os.ErrProcessDone
	}

	AllowSetForegroundWindow(info.PID)

	body, err := json.Marshal(cmd)
	if err != nil {
		return false, err
	}
	req, err := http.NewRequest(http.MethodPost, strings.TrimRight(info.Origin, "/")+"/_desktop_command", bytes.NewReader(body))
	if err != nil {
		return false, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Desktop-Token", info.Token)

	// Explicitly bypass any system HTTP proxy when talking to 127.0.0.1 and keep
	// loopback TCP dial fast so recycled PIDs on closed ports never stall startup.
	client := &http.Client{
		Timeout: 1500 * time.Millisecond,
		Transport: &http.Transport{
			Proxy: nil,
			DialContext: (&net.Dialer{
				Timeout: 300 * time.Millisecond,
			}).DialContext,
		},
	}
	resp, err := client.Do(req)
	if err != nil {
		return false, err
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
	}()
	if resp.StatusCode != http.StatusOK {
		return false, fmt.Errorf("desktop IPC rejected with HTTP %d", resp.StatusCode)
	}
	return true, nil
}
