package config

import (
	"bytes"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"

	"github.com/BurntSushi/toml"
)

type Config struct {
	DataDir  string         `toml:"data_dir"`
	Cloud    CloudConfig    `toml:"cloud"`
	Telegram TelegramConfig `toml:"telegram"`
	Proxy    ProxyConfig    `toml:"proxy"`
	Sync     SyncConfig     `toml:"sync"`
	Server   ServerConfig   `toml:"server"`
	Desktop  DesktopConfig  `toml:"desktop"`

	ConfigPath string `toml:"-"`
	RawDataDir string `toml:"-"`
}

type CloudConfig struct {
	BaseURL    string `toml:"base_url"`
	AdminToken string `toml:"admin_token"`
}

type TelegramConfig struct {
	APIID               int    `toml:"api_id"`
	APIHash             string `toml:"api_hash"`
	BotToken            string `toml:"bot_token"`
	StorageChatID       int64  `toml:"storage_chat_id"`
	UploadThreads       int    `toml:"upload_threads"`
	DownloadPrefetchMiB int    `toml:"download_prefetch_mib"`
}

type ProxyConfig struct {
	URL        string `toml:"url"`
	ProxyCloud *bool  `toml:"proxy_cloud"`
}

func (p ProxyConfig) CloudProxyEnabled() bool {
	if p.ProxyCloud == nil {
		return true
	}
	return *p.ProxyCloud
}

type SyncConfig struct {
	IntervalSeconds int `toml:"interval_seconds"`
	PageSize        int `toml:"page_size"`
}

type ServerConfig struct {
	Listen             string `toml:"listen"`
	EnableWebUI        *bool  `toml:"enable_web_ui"`
	EnableWebDAV       *bool  `toml:"enable_webdav"`
	WebUIPassword      string `toml:"web_ui_password"`
	WebDAVUsername     string `toml:"webdav_username"`
	WebDAVPassword     string `toml:"webdav_password"`
	PreferCloudPreview bool   `toml:"prefer_cloud_preview"`
	MediaCacheMaxMiB   int    `toml:"media_cache_max_mib"`
}

type DesktopConfig struct {
	CloseToTray        *bool  `toml:"close_to_tray"`
	StartMinimized     bool   `toml:"start_minimized"`
	ExternalPlayer     string `toml:"external_player"`
	FFmpegPath         string `toml:"ffmpeg_path"`
	DiagnosticsEnabled bool   `toml:"diagnostics_enabled"`
}

func BoolPtr(v bool) *bool {
	return &v
}

func (s ServerConfig) WebUIEnabled() bool {
	if s.EnableWebUI == nil {
		return true
	}
	return *s.EnableWebUI
}

func (s ServerConfig) WebDAVEnabled() bool {
	if s.EnableWebDAV == nil {
		return true
	}
	return *s.EnableWebDAV
}

func (d DesktopConfig) CloseToTrayEnabled() bool {
	if d.CloseToTray == nil {
		return true
	}
	return *d.CloseToTray
}

// DefaultConfigPath resolves the config file path with portable-first precedence:
// 1. Existing config.toml next to the executable, in cwd, or in repo client/ dir
// 2. User config directory (%AppData%\TelegramCloudDrive\config.toml on Windows)
func DefaultConfigPath() string {
	var candidates []string
	if exe, err := os.Executable(); err == nil {
		exeDir := filepath.Dir(exe)
		candidates = append(candidates,
			filepath.Join(exeDir, "config.toml"),
			filepath.Join(exeDir, "..", "config.toml"),
		)
	}
	if cwd, err := os.Getwd(); err == nil {
		candidates = append(candidates,
			filepath.Join(cwd, "config.toml"),
			filepath.Join(cwd, "client", "config.toml"),
		)
	}
	for _, p := range candidates {
		abs, err := filepath.Abs(p)
		if err != nil {
			continue
		}
		if info, err := os.Stat(abs); err == nil && !info.IsDir() {
			return abs
		}
	}
	if dir, err := os.UserConfigDir(); err == nil && dir != "" {
		return filepath.Join(dir, "TelegramCloudDrive", "config.toml")
	}
	if exe, err := os.Executable(); err == nil {
		return filepath.Join(filepath.Dir(exe), "config.toml")
	}
	return "config.toml"
}

func Default(path string) (*Config, error) {
	if strings.TrimSpace(path) == "" {
		path = DefaultConfigPath()
	}
	absPath, err := filepath.Abs(path)
	if err != nil {
		return nil, fmt.Errorf("resolve config path: %w", err)
	}
	cfg := &Config{
		DataDir:    "./data",
		RawDataDir: "./data",
		Telegram: TelegramConfig{
			UploadThreads:       4,
			DownloadPrefetchMiB: 4,
		},
		Proxy: ProxyConfig{
			ProxyCloud: BoolPtr(true),
		},
		Sync: SyncConfig{
			IntervalSeconds: 30,
			PageSize:        500,
		},
		Server: ServerConfig{
			Listen:           "127.0.0.1:8788",
			EnableWebUI:      BoolPtr(true),
			EnableWebDAV:     BoolPtr(true),
			MediaCacheMaxMiB: 200,
		},
		Desktop: DesktopConfig{
			CloseToTray:    BoolPtr(true),
			StartMinimized: false,
		},
		ConfigPath: absPath,
	}
	cfg.Normalize()
	return cfg, nil
}

func Load(path string) (*Config, error) {
	if strings.TrimSpace(path) == "" {
		path = DefaultConfigPath()
	}
	absPath, err := filepath.Abs(path)
	if err != nil {
		return nil, fmt.Errorf("resolve config path: %w", err)
	}
	raw, err := os.ReadFile(absPath)
	if err != nil {
		return nil, fmt.Errorf("read config %s: %w", absPath, err)
	}
	cfg := &Config{
		DataDir: "./data",
		Telegram: TelegramConfig{
			UploadThreads:       4,
			DownloadPrefetchMiB: 4,
		},
		Proxy: ProxyConfig{
			ProxyCloud: BoolPtr(true),
		},
		Sync: SyncConfig{
			IntervalSeconds: 30,
			PageSize:        500,
		},
		Server: ServerConfig{
			Listen:           "127.0.0.1:8788",
			MediaCacheMaxMiB: 200,
		},
	}
	if _, err := toml.Decode(string(raw), cfg); err != nil {
		return nil, fmt.Errorf("parse config %s: %w", absPath, err)
	}
	cfg.ConfigPath = absPath
	cfg.RawDataDir = strings.TrimSpace(cfg.DataDir)
	if cfg.RawDataDir == "" {
		cfg.RawDataDir = "./data"
	}
	cfg.Normalize()
	return cfg, nil
}

// LoadOrDefault loads an existing config file, or returns a valid default config
// skeleton with exists=false if the file does not yet exist.
func LoadOrDefault(path string) (*Config, bool, error) {
	if strings.TrimSpace(path) == "" {
		path = DefaultConfigPath()
	}
	cfg, err := Load(path)
	if err == nil {
		return cfg, true, nil
	}
	if errors.Is(err, os.ErrNotExist) {
		def, derr := Default(path)
		return def, false, derr
	}
	return nil, false, err
}

func (c *Config) Normalize() {
	c.Cloud.BaseURL = strings.TrimRight(strings.TrimSpace(c.Cloud.BaseURL), "/")
	c.Cloud.AdminToken = strings.TrimSpace(c.Cloud.AdminToken)
	c.Telegram.APIHash = strings.TrimSpace(c.Telegram.APIHash)
	c.Telegram.BotToken = strings.TrimSpace(c.Telegram.BotToken)
	c.Proxy.URL = strings.TrimSpace(c.Proxy.URL)
	c.Server.Listen = strings.TrimSpace(c.Server.Listen)
	c.Server.WebDAVUsername = strings.TrimSpace(c.Server.WebDAVUsername)
	c.Desktop.ExternalPlayer = strings.TrimSpace(c.Desktop.ExternalPlayer)
	c.Desktop.FFmpegPath = strings.Trim(strings.TrimSpace(c.Desktop.FFmpegPath), `"'`)
	if c.Server.Listen == "" {
		c.Server.Listen = "127.0.0.1:8788"
	}
	if c.Server.MediaCacheMaxMiB < 0 {
		c.Server.MediaCacheMaxMiB = 200
	} else if c.Server.MediaCacheMaxMiB > 4096 {
		c.Server.MediaCacheMaxMiB = 4096
	}
	if c.Server.EnableWebUI == nil {
		c.Server.EnableWebUI = BoolPtr(true)
	}
	if c.Server.EnableWebDAV == nil {
		c.Server.EnableWebDAV = BoolPtr(true)
	}
	if c.Desktop.CloseToTray == nil {
		c.Desktop.CloseToTray = BoolPtr(true)
	}
	if c.Proxy.ProxyCloud == nil {
		c.Proxy.ProxyCloud = BoolPtr(true)
	}
	if c.Sync.IntervalSeconds < 5 {
		c.Sync.IntervalSeconds = 30
	}
	if c.Sync.PageSize < 1 || c.Sync.PageSize > 1000 {
		c.Sync.PageSize = 500
	}
	if c.Telegram.UploadThreads < 1 || c.Telegram.UploadThreads > 8 {
		c.Telegram.UploadThreads = 4
	}
	if c.Telegram.DownloadPrefetchMiB < 1 || c.Telegram.DownloadPrefetchMiB > 32 {
		c.Telegram.DownloadPrefetchMiB = 4
	}
	if c.RawDataDir == "" {
		c.RawDataDir = strings.TrimSpace(c.DataDir)
	}
	if c.RawDataDir == "" {
		c.RawDataDir = "./data"
	}
	if filepath.IsAbs(c.RawDataDir) {
		c.DataDir = filepath.Clean(c.RawDataDir)
	} else if c.ConfigPath != "" {
		c.DataDir = filepath.Join(filepath.Dir(c.ConfigPath), c.RawDataDir)
	} else {
		c.DataDir = c.RawDataDir
	}
}

func (c *Config) Clone() *Config {
	if c == nil {
		return nil
	}
	cp := *c
	cp.Server.EnableWebUI = BoolPtr(c.Server.WebUIEnabled())
	cp.Server.EnableWebDAV = BoolPtr(c.Server.WebDAVEnabled())
	cp.Desktop.CloseToTray = BoolPtr(c.Desktop.CloseToTrayEnabled())
	cp.Proxy.ProxyCloud = BoolPtr(c.Proxy.CloudProxyEnabled())
	return &cp
}

// Save atomically persists the configuration to ConfigPath as readable TOML.
func (c *Config) Save() error {
	if strings.TrimSpace(c.ConfigPath) == "" {
		c.ConfigPath = DefaultConfigPath()
	}
	absPath, err := filepath.Abs(c.ConfigPath)
	if err != nil {
		return fmt.Errorf("resolve config path: %w", err)
	}
	c.ConfigPath = absPath
	c.Normalize()

	if err := os.MkdirAll(filepath.Dir(absPath), 0o755); err != nil {
		return fmt.Errorf("create config directory: %w", err)
	}

	// Serialize with RawDataDir preserved so portable relative paths stay relative.
	out := c.Clone()
	if out.RawDataDir != "" {
		out.DataDir = out.RawDataDir
	}

	var buf bytes.Buffer
	buf.WriteString("# Telegram Cloud Drive 本地客户端配置（可由桌面客户端自动维护）\n\n")
	enc := toml.NewEncoder(&buf)
	enc.Indent = ""
	if err := enc.Encode(out); err != nil {
		return fmt.Errorf("encode config toml: %w", err)
	}

	tmpPath := absPath + ".tmp"
	f, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return fmt.Errorf("open temp config: %w", err)
	}
	if _, err := f.Write(buf.Bytes()); err != nil {
		_ = f.Close()
		_ = os.Remove(tmpPath)
		return fmt.Errorf("write temp config: %w", err)
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmpPath)
		return fmt.Errorf("sync temp config: %w", err)
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("close temp config: %w", err)
	}
	if err := os.Rename(tmpPath, absPath); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("replace config file: %w", err)
	}
	return nil
}

func (c *Config) ValidateCloud() error {
	if c.Cloud.BaseURL == "" {
		return errors.New("cloud.base_url 不能为空")
	}
	if !strings.HasPrefix(c.Cloud.BaseURL, "http://") && !strings.HasPrefix(c.Cloud.BaseURL, "https://") {
		return errors.New("cloud.base_url 必须以 http:// 或 https:// 开头")
	}
	if len(c.Cloud.AdminToken) < 8 {
		return errors.New("cloud.admin_token 长度至少为 8 个字符")
	}
	return nil
}

func (c *Config) CloudConfigured() bool {
	return c.ValidateCloud() == nil
}

func (c *Config) CloudPartiallyFilled() bool {
	return c.Cloud.BaseURL != "" || c.Cloud.AdminToken != ""
}

func (c *Config) ValidateTelegram() error {
	if c.Telegram.APIID <= 0 {
		return errors.New("telegram.api_id 必须为正整数（从 my.telegram.org 获取）")
	}
	if c.Telegram.APIHash == "" {
		return errors.New("telegram.api_hash 不能为空")
	}
	if !strings.Contains(c.Telegram.BotToken, ":") {
		return errors.New("telegram.bot_token 格式无效")
	}
	if c.Telegram.StorageChatID >= 0 {
		return errors.New("telegram.storage_chat_id 应为频道数字 ID（例如 -1001234567890）")
	}
	return nil
}

func (c *Config) TelegramConfigured() bool {
	return c.ValidateTelegram() == nil
}

func (c *Config) TelegramPartiallyFilled() bool {
	return c.Telegram.APIID != 0 || c.Telegram.APIHash != "" || c.Telegram.BotToken != "" || c.Telegram.StorageChatID != 0
}

func (c *Config) ValidateServer() error {
	host, port, err := net.SplitHostPort(c.Server.Listen)
	if err != nil || strings.TrimSpace(port) == "" {
		return errors.New("server.listen 格式无效，请填写如 127.0.0.1:8788")
	}
	_ = host
	if c.Server.WebUIPassword != "" && len(c.Server.WebUIPassword) < 8 {
		return errors.New("server.web_ui_password 长度至少为 8 个字符（留空表示本机免密）")
	}
	return nil
}

func (c *Config) DBPath() string {
	return filepath.Join(c.DataDir, "mirror.db")
}

func (c *Config) SessionPath() string {
	return filepath.Join(c.DataDir, "telegram.session")
}

func (c *Config) EnsureDataDir() error {
	return os.MkdirAll(c.DataDir, 0o755)
}
