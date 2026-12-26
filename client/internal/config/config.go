package config

import (
	"errors"
	"fmt"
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

	ConfigPath string `toml:"-"`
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
	URL string `toml:"url"`
}

type SyncConfig struct {
	IntervalSeconds int `toml:"interval_seconds"`
	PageSize        int `toml:"page_size"`
}

type ServerConfig struct {
	Listen         string `toml:"listen"`
	WebDAVUsername string `toml:"webdav_username"`
	WebDAVPassword string `toml:"webdav_password"`
}

func Load(path string) (*Config, error) {
	if path == "" {
		path = "config.toml"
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
		Sync: SyncConfig{
			IntervalSeconds: 30,
			PageSize:        500,
		},
		Server: ServerConfig{
			Listen: "127.0.0.1:8788",
		},
	}
	if _, err := toml.Decode(string(raw), cfg); err != nil {
		return nil, fmt.Errorf("parse config %s: %w", absPath, err)
	}
	cfg.ConfigPath = absPath
	cfg.Cloud.BaseURL = strings.TrimRight(strings.TrimSpace(cfg.Cloud.BaseURL), "/")
	cfg.Cloud.AdminToken = strings.TrimSpace(cfg.Cloud.AdminToken)
	cfg.Telegram.APIHash = strings.TrimSpace(cfg.Telegram.APIHash)
	cfg.Telegram.BotToken = strings.TrimSpace(cfg.Telegram.BotToken)
	cfg.Proxy.URL = strings.TrimSpace(cfg.Proxy.URL)
	cfg.Server.Listen = strings.TrimSpace(cfg.Server.Listen)
	if cfg.Server.Listen == "" {
		cfg.Server.Listen = "127.0.0.1:8788"
	}
	if cfg.Sync.IntervalSeconds < 5 {
		cfg.Sync.IntervalSeconds = 30
	}
	if cfg.Sync.PageSize < 1 || cfg.Sync.PageSize > 1000 {
		cfg.Sync.PageSize = 500
	}
	if cfg.Telegram.UploadThreads < 1 || cfg.Telegram.UploadThreads > 8 {
		cfg.Telegram.UploadThreads = 4
	}
	if cfg.Telegram.DownloadPrefetchMiB < 1 || cfg.Telegram.DownloadPrefetchMiB > 32 {
		cfg.Telegram.DownloadPrefetchMiB = 4
	}
	if !filepath.IsAbs(cfg.DataDir) {
		cfg.DataDir = filepath.Join(filepath.Dir(absPath), cfg.DataDir)
	}
	return cfg, nil
}

func (c *Config) ValidateCloud() error {
	if c.Cloud.BaseURL == "" {
		return errors.New("cloud.base_url 不能为空")
	}
	if len(c.Cloud.AdminToken) < 8 {
		return errors.New("cloud.admin_token 长度至少为 8 个字符")
	}
	return nil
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

func (c *Config) DBPath() string {
	return filepath.Join(c.DataDir, "mirror.db")
}

func (c *Config) SessionPath() string {
	return filepath.Join(c.DataDir, "telegram.session")
}

func (c *Config) EnsureDataDir() error {
	return os.MkdirAll(c.DataDir, 0o755)
}
