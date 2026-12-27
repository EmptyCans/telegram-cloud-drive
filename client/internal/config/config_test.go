package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLoadOrDefaultAndSaveRoundTrip(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "sub", "config.toml")

	cfg, exists, err := LoadOrDefault(cfgPath)
	if err != nil {
		t.Fatalf("LoadOrDefault failed: %v", err)
	}
	if exists {
		t.Fatalf("expected exists=false for missing config")
	}
	if !cfg.Server.WebUIEnabled() || !cfg.Server.WebDAVEnabled() || !cfg.Desktop.CloseToTrayEnabled() {
		t.Fatalf("expected default booleans to be true")
	}
	if cfg.CloudConfigured() || cfg.TelegramConfigured() {
		t.Fatalf("expected empty default config to report unconfigured")
	}

	cfg.Cloud.BaseURL = "https://drive.example.com/"
	cfg.Cloud.AdminToken = "super-secret-token"
	cfg.Telegram.APIID = 123456
	cfg.Telegram.APIHash = "abcdef1234567890"
	cfg.Telegram.BotToken = "123456:ABC-DEF"
	cfg.Telegram.StorageChatID = -1001234567890
	cfg.Proxy.URL = "direct"
	cfg.Server.Listen = "127.0.0.1:18788"
	cfg.Server.EnableWebUI = BoolPtr(false)
	cfg.Server.EnableWebDAV = BoolPtr(true)
	cfg.Desktop.CloseToTray = BoolPtr(false)
	cfg.Desktop.StartMinimized = true

	if err := cfg.Save(); err != nil {
		t.Fatalf("Save failed: %v", err)
	}

	raw, err := os.ReadFile(cfgPath)
	if err != nil {
		t.Fatalf("ReadFile saved config failed: %v", err)
	}
	if !strings.Contains(string(raw), `data_dir = "./data"`) {
		t.Fatalf("expected relative data_dir preserved in saved TOML:\n%s", string(raw))
	}

	loaded, exists, err := LoadOrDefault(cfgPath)
	if err != nil {
		t.Fatalf("LoadOrDefault after Save failed: %v", err)
	}
	if !exists {
		t.Fatalf("expected exists=true after Save")
	}
	if loaded.Cloud.BaseURL != "https://drive.example.com" {
		t.Fatalf("expected trimmed BaseURL, got %q", loaded.Cloud.BaseURL)
	}
	if loaded.Server.WebUIEnabled() {
		t.Fatalf("expected EnableWebUI=false")
	}
	if !loaded.Server.WebDAVEnabled() {
		t.Fatalf("expected EnableWebDAV=true")
	}
	if loaded.Desktop.CloseToTrayEnabled() {
		t.Fatalf("expected CloseToTray=false")
	}
	if !loaded.Desktop.StartMinimized {
		t.Fatalf("expected StartMinimized=true")
	}
	if !loaded.CloudConfigured() || !loaded.TelegramConfigured() {
		t.Fatalf("expected saved config to be fully configured")
	}

	// Second Save should atomically overwrite existing file on Windows too.
	loaded.Server.EnableWebUI = BoolPtr(true)
	if err := loaded.Save(); err != nil {
		t.Fatalf("second Save failed: %v", err)
	}
	reloaded, err := Load(cfgPath)
	if err != nil {
		t.Fatalf("Load after second Save failed: %v", err)
	}
	if !reloaded.Server.WebUIEnabled() {
		t.Fatalf("expected EnableWebUI=true after overwrite")
	}
}

func TestLegacyTOMLDefaultsBooleansToTrue(t *testing.T) {
	dir := t.TempDir()
	cfgPath := filepath.Join(dir, "config.toml")
	legacy := `
data_dir = "./data"

[cloud]
base_url = "https://legacy.example.com"
admin_token = "legacy-token-12345"

[server]
listen = "127.0.0.1:8788"
`
	if err := os.WriteFile(cfgPath, []byte(legacy), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, err := Load(cfgPath)
	if err != nil {
		t.Fatalf("Load legacy TOML failed: %v", err)
	}
	if !cfg.Server.WebUIEnabled() || !cfg.Server.WebDAVEnabled() || !cfg.Desktop.CloseToTrayEnabled() {
		t.Fatalf("legacy config should default enable_web_ui, enable_webdav, close_to_tray to true")
	}
}
