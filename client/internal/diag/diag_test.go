package diag

import (
	"strings"
	"testing"
	"time"
)

func TestRedactionAndAnonymization(t *testing.T) {
	if got := RedactProxyURL("socks5://alice:supersecret@127.0.0.1:1080"); got != "socks5://127.0.0.1:1080" {
		t.Fatalf("RedactProxyURL leaked credentials: %q", got)
	}
	if got := ScrubSensitiveText("GET https://api.telegram.org/file/bot123456:AAH-SecretToken/doc.mp4?st=abcdef12345"); strings.Contains(got, "AAH-SecretToken") || strings.Contains(got, "abcdef12345") {
		t.Fatalf("ScrubSensitiveText leaked secrets: %q", got)
	}
	anon := AnonymizeFileName("私人家庭录像-2026.mp4", "salt1")
	if strings.Contains(anon, "私人") || !strings.HasSuffix(anon, ".mp4]") {
		t.Fatalf("unexpected AnonymizeFileName output: %q", anon)
	}
}

func TestCollectorRollingDiskPersistenceAndZeroCostOff(t *testing.T) {
	dir := t.TempDir()
	t.Cleanup(func() {
		Configure("", false)
	})

	// When disabled, events and counters must be completely ignored (zero allocation / zero disk files).
	Configure(dir, false)
	RecordEvent(Event{Kind: "upload", Name: "ignored.mp4"})
	if files, bytes := DiskStats(dir); files != 0 || bytes != 0 {
		t.Fatalf("expected 0 disk files when disabled, got files=%d bytes=%d", files, bytes)
	}

	// Enable diagnostics, record stream chunks + events, flush via Shutdown/re-open to verify cross-restart persistence.
	Configure(dir, true)
	sessionKey := "-100123:42"
	BindMessageEntry(sessionKey, "entry-1", "concert-4k.mkv")
	OpenStreamSession(sessionKey, 100*1024*1024, 512*1024, 5)
	RecordChunkCacheHit(sessionKey, "l1", 0, 100*1024*1024, 512*1024)
	RecordRemoteChunkFetch(sessionKey, "play", 5, 50*1024*1024, 100*1024*1024, 512*1024, 920*time.Millisecond, &ChunkCallTrace{
		SlotWaitMs: 120.5,
		RPCMs:      799.5,
		Route:      "regular_slot",
	}, nil)
	RecordEvent(Event{
		Kind:    "upload",
		EntryID: "entry-2",
		Name:    "secret-demo.flac",
		Size:    38420480,
		DurMs:   1240.5,
		Phases: []PhaseSpan{
			{Name: "mediameta", DurMs: 12.4},
			{Name: "mtproto_parts", DurMs: 1120.0},
			{Name: "cloud_register", DurMs: 108.1},
		},
	})
	CloseStreamSession(sessionKey)

	// Simulate clean shutdown + restart to verify persisted NDJSON survives restart and anonymizes on export.
	Configure(dir, false)
	if files, bytes := DiskStats(dir); files == 0 || bytes == 0 {
		t.Fatalf("expected persisted NDJSON file in %s, got files=%d bytes=%d", dir, files, bytes)
	}

	Configure(dir, true)
	bundle := Global().BuildExportBundle(true, map[string]any{
		"proxy_url": RedactProxyURL("http://user:pwd@127.0.0.1:7890"),
	})
	if len(bundle.PersistedDiskEvents) < 2 {
		t.Fatalf("expected >=2 persisted events across restart, got %d", len(bundle.PersistedDiskEvents))
	}
	for _, ev := range bundle.PersistedDiskEvents {
		if strings.Contains(ev.Name, "concert") || strings.Contains(ev.Name, "secret-demo") {
			t.Fatalf("expected anonymized event filename, got %q", ev.Name)
		}
	}
	if bundle.Environment["proxy_url"] != "http://127.0.0.1:7890" {
		t.Fatalf("expected redacted proxy_url in export environment, got %v", bundle.Environment["proxy_url"])
	}
}
