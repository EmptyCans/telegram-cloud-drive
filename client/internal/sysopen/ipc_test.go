package sysopen

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
)

func TestDesktopIPCRoundTripAndPIDGuard(t *testing.T) {
	dir := t.TempDir()
	const tok = "ipc-test-token-123"

	var received DesktopCommand
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/_desktop_command" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("X-Desktop-Token") != tok {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if err := json.NewDecoder(r.Body).Decode(&received); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer ts.Close()

	// Write IPC info with a different PID so SendCommandToRunning doesn't skip self.
	otherPID := os.Getpid() + 100000
	if err := WriteIPCFile(dir, IPCInfo{PID: otherPID, Origin: ts.URL, Token: tok}); err != nil {
		t.Fatalf("WriteIPCFile failed: %v", err)
	}

	ok, err := SendCommandToRunning(dir, DesktopCommand{
		Action: "open",
		ID:     "5f6c7908-dc23-4fc7-85cd-da29c8f599c0",
		Folder: "folder-1",
		Origin: "https://store.y-kh.space",
	})
	if err != nil || !ok {
		t.Fatalf("SendCommandToRunning = (%v, %v), want (true, nil)", ok, err)
	}
	if received.Action != "open" || received.ID != "5f6c7908-dc23-4fc7-85cd-da29c8f599c0" || received.Folder != "folder-1" {
		t.Fatalf("unexpected received command: %+v", received)
	}

	// RemoveIPCFile with mismatched PID must keep the file intact.
	RemoveIPCFile(dir, otherPID+1)
	if _, err := ReadIPCFile(dir); err != nil {
		t.Fatalf("RemoveIPCFile removed file for wrong PID: %v", err)
	}

	// RemoveIPCFile with matching PID deletes the file.
	RemoveIPCFile(dir, otherPID)
	if _, err := ReadIPCFile(dir); !os.IsNotExist(err) {
		t.Fatalf("expected file removed, got err=%v", err)
	}
}
