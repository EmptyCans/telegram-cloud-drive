package cloud

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/proxy"

	"github.com/innboom/telegram-cloud-drive/client/internal/store"
)

type SiteConfig struct {
	Title          string `json:"title"`
	Description    string `json:"description"`
	MaxUploadMiB   int    `json:"maxUploadMiB"`
	MediaEdgeCache bool   `json:"mediaEdgeCache"`
}

type Client struct {
	baseURL     string
	adminToken  string
	proxyURL    string
	transport   *http.Transport
	httpClient  *http.Client
	proxyClient *http.Client

	cfgMu       sync.RWMutex
	cachedCfg   *SiteConfig
	cachedUntil time.Time
}

type APIError struct {
	Status  int
	Message string
}

func (e *APIError) Error() string {
	return fmt.Sprintf("cloud API error (%d): %s", e.Status, e.Message)
}

type SyncResponse struct {
	Entries    []store.Entry `json:"entries"`
	HeadSeq    int64         `json:"head_seq"`
	NextSeq    int64         `json:"next_seq"`
	NextID     string        `json:"next_id"`
	HasMore    bool          `json:"has_more"`
	ServerTime string        `json:"server_time"`
}

type RegisterRequest struct {
	Parent            *string         `json:"parent"`
	Name              string          `json:"name"`
	Mime              string          `json:"mime,omitempty"`
	Size              int64           `json:"size"`
	StorageMode       string          `json:"storage_mode"`
	TelegramChatID    string          `json:"telegram_chat_id,omitempty"`
	TelegramMessageID string          `json:"telegram_message_id,omitempty"`
	TelegramFileID    *string         `json:"telegram_file_id,omitempty"`
	Tags              []string        `json:"tags,omitempty"`
	StorageMeta       json.RawMessage `json:"storage_meta,omitempty"`
	Overwrite         bool            `json:"overwrite,omitempty"`
	AutoRename        bool            `json:"auto_rename,omitempty"`
}

type ReplacedRef struct {
	ID                string  `json:"id"`
	TelegramChatID    *string `json:"telegram_chat_id"`
	TelegramMessageID *string `json:"telegram_message_id"`
}

type RegisterResponse struct {
	store.Entry
	Replaced []ReplacedRef `json:"replaced"`
}

func ReplacedTelegramRefs(replaced []ReplacedRef, defaultChatID int64) ([]store.TelegramRef, []string) {
	if len(replaced) == 0 {
		return nil, nil
	}
	refs := make([]store.TelegramRef, 0, len(replaced))
	ids := make([]string, 0, len(replaced))
	for _, old := range replaced {
		if old.ID != "" {
			ids = append(ids, old.ID)
		}
		if ref, ok := store.ResolveTelegramRef(old.TelegramChatID, old.TelegramMessageID, defaultChatID); ok {
			refs = append(refs, ref)
		}
	}
	return refs, ids
}

type CreateFolderResponse struct {
	ID       string  `json:"id"`
	ParentID *string `json:"parent_id"`
	Name     string  `json:"name"`
}

type DeleteResponse struct {
	Removed             int `json:"removed"`
	OriginalConfirmed   int `json:"originalConfirmed"`
	OriginalUnconfirmed int `json:"originalUnconfirmed"`
}

func New(baseURL, adminToken string) *Client {
	return NewWithProxy(baseURL, adminToken, "")
}

// NewWithProxy creates a Cloud API client with shared HTTP/2 connection pooling
// and optional HTTP/SOCKS5 proxy support (bypassed automatically for loopback URLs).
func NewWithProxy(baseURL, adminToken, proxyURL string) *Client {
	tr := buildTransport(baseURL, proxyURL)
	return &Client{
		baseURL:     baseURL,
		adminToken:  adminToken,
		proxyURL:    strings.TrimSpace(proxyURL),
		transport:   tr,
		httpClient:  &http.Client{Transport: tr, Timeout: 60 * time.Second},
		proxyClient: &http.Client{Transport: tr, Timeout: 5 * time.Minute},
	}
}

func isLoopbackBaseURL(baseURL string) bool {
	u, err := url.Parse(baseURL)
	if err != nil {
		return false
	}
	host := u.Hostname()
	if strings.EqualFold(host, "localhost") {
		return true
	}
	if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
		return true
	}
	return false
}

func buildTransport(baseURL, proxyURL string) *http.Transport {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.MaxIdleConns = 100
	tr.MaxIdleConnsPerHost = 16
	tr.IdleConnTimeout = 90 * time.Second
	tr.ForceAttemptHTTP2 = true

	p := strings.TrimSpace(proxyURL)
	if p == "" || strings.EqualFold(p, "direct") || isLoopbackBaseURL(baseURL) {
		tr.Proxy = nil
		return tr
	}
	u, err := url.Parse(p)
	if err != nil {
		log.Printf("[cloud] 代理地址 %q 解析失败，已回退直连: %v", p, err)
		tr.Proxy = nil
		return tr
	}
	switch strings.ToLower(u.Scheme) {
	case "http", "https":
		tr.Proxy = http.ProxyURL(u)
	case "socks5", "socks5h":
		baseDialer := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}
		if d, err := proxy.FromURL(u, baseDialer); err == nil {
			tr.Proxy = nil
			if cd, ok := d.(proxy.ContextDialer); ok {
				tr.DialContext = cd.DialContext
			} else {
				tr.DialContext = func(_ context.Context, network, addr string) (net.Conn, error) {
					return d.Dial(network, addr)
				}
			}
		} else {
			log.Printf("[cloud] SOCKS5 代理 %q 初始化失败，已回退直连: %v", p, err)
			tr.Proxy = nil
		}
	default:
		log.Printf("[cloud] 不支持的代理协议 %q，已回退直连", u.Scheme)
		tr.Proxy = nil
	}
	return tr
}

func (c *Client) Close() {
	if c != nil && c.transport != nil {
		c.transport.CloseIdleConnections()
	}
}

func (c *Client) BaseURL() string {
	return c.baseURL
}

func (c *Client) CachedConfig() (*SiteConfig, bool) {
	c.cfgMu.RLock()
	defer c.cfgMu.RUnlock()
	if c.cachedCfg == nil {
		return nil, false
	}
	cp := *c.cachedCfg
	return &cp, time.Now().Before(c.cachedUntil)
}

func (c *Client) GetConfig(ctx context.Context, fresh bool) (*SiteConfig, error) {
	if !fresh {
		c.cfgMu.RLock()
		if c.cachedCfg != nil && time.Now().Before(c.cachedUntil) {
			cp := *c.cachedCfg
			c.cfgMu.RUnlock()
			return &cp, nil
		}
		c.cfgMu.RUnlock()
	}
	var cfg SiteConfig
	if err := c.doJSON(ctx, http.MethodGet, "/api/config", nil, &cfg); err != nil {
		return nil, err
	}
	if cfg.MaxUploadMiB <= 0 {
		cfg.MaxUploadMiB = 20
	}
	c.cfgMu.Lock()
	cp := cfg
	c.cachedCfg = &cp
	c.cachedUntil = time.Now().Add(20 * time.Second)
	c.cfgMu.Unlock()
	return &cfg, nil
}

func (c *Client) InvalidateConfigCache() {
	c.cfgMu.Lock()
	c.cachedCfg = nil
	c.cachedUntil = time.Time{}
	c.cfgMu.Unlock()
}

// ProxyRequest forwards an HTTP request to the cloud Worker with admin Bearer auth.
// Returns the upstream HTTP status code (0 on transport error).
func (c *Client) ProxyRequest(w http.ResponseWriter, r *http.Request, body io.Reader, contentLength int64) (int, error) {
	target := c.baseURL + r.URL.RequestURI()
	req, err := http.NewRequestWithContext(r.Context(), r.Method, target, body)
	if err != nil {
		return 0, err
	}
	if contentLength >= 0 {
		req.ContentLength = contentLength
	}
	req.Header.Set("Authorization", "Bearer "+c.adminToken)
	for _, h := range []string{"Content-Type", "Accept", "Range", "If-None-Match", "X-Media-Meta", "X-Media-Thumb"} {
		if v := r.Header.Get(h); v != "" {
			req.Header.Set(h, v)
		}
	}
	resp, err := c.proxyClient.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()

	for k, vals := range resp.Header {
		switch http.CanonicalHeaderKey(k) {
		case "Connection", "Keep-Alive", "Transfer-Encoding", "Proxy-Authenticate", "Proxy-Authorization", "Te", "Trailer", "Upgrade":
			continue
		}
		for _, v := range vals {
			w.Header().Add(k, v)
		}
	}
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, resp.Body)
	return resp.StatusCode, nil
}

func (c *Client) Health(ctx context.Context) error {
	var out struct {
		Status string `json:"status"`
	}
	if err := c.doJSON(ctx, http.MethodGet, "/api/health", nil, &out); err != nil {
		return err
	}
	if out.Status != "ok" {
		return fmt.Errorf("unexpected health status: %q", out.Status)
	}
	return nil
}

func (c *Client) CheckSession(ctx context.Context) error {
	var out struct {
		OK bool `json:"ok"`
	}
	if err := c.doJSON(ctx, http.MethodGet, "/api/session", nil, &out); err != nil {
		return err
	}
	if !out.OK {
		return fmt.Errorf("云端管理员认证未通过")
	}
	return nil
}

func (c *Client) Sync(ctx context.Context, sinceSeq int64, sinceID string, limit int) (*SyncResponse, error) {
	q := url.Values{}
	q.Set("since_seq", strconv.FormatInt(sinceSeq, 10))
	if sinceID != "" {
		q.Set("since_id", sinceID)
	}
	if limit > 0 {
		q.Set("limit", strconv.Itoa(limit))
	}
	var out SyncResponse
	if err := c.doJSON(ctx, http.MethodGet, "/api/sync?"+q.Encode(), nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *Client) RegisterEntry(ctx context.Context, req RegisterRequest) (*RegisterResponse, error) {
	var out RegisterResponse
	if err := c.doJSON(ctx, http.MethodPost, "/api/entries/register", req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *Client) CreateFolder(ctx context.Context, parentID *string, name string) (*CreateFolderResponse, error) {
	payload := map[string]any{
		"parent": parentID,
		"name":   name,
	}
	var out CreateFolderResponse
	if err := c.doJSON(ctx, http.MethodPost, "/api/folders", payload, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (c *Client) RenameEntry(ctx context.Context, id, newName string) error {
	return c.doJSON(ctx, http.MethodPatch, "/api/entries/"+url.PathEscape(id), map[string]any{
		"name": newName,
	}, nil)
}

func (c *Client) MoveEntry(ctx context.Context, id string, parentID *string) error {
	return c.doJSON(ctx, http.MethodPatch, "/api/entries/"+url.PathEscape(id), map[string]any{
		"parent": parentID,
	}, nil)
}

func (c *Client) UpdateEntryMediaMeta(ctx context.Context, id string, media any) error {
	return c.doJSON(ctx, http.MethodPatch, "/api/entries/"+url.PathEscape(id), map[string]any{
		"media_meta": media,
	}, nil)
}

func (c *Client) DeleteEntry(ctx context.Context, id string) (*DeleteResponse, error) {
	var out DeleteResponse
	if err := c.doJSON(ctx, http.MethodDelete, "/api/entries/"+url.PathEscape(id)+"?legacy=skip", nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// FetchEntryMedia downloads a direct (<=20 MiB) entry through the cloud Worker
// (benefiting from Cloudflare datacenter egress to api.telegram.org).
func (c *Client) FetchEntryMedia(ctx context.Context, entryID string, preview bool, maxBytes int64) ([]byte, string, error) {
	suffix := "/download"
	if preview {
		suffix = "/preview"
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+"/api/entries/"+url.PathEscape(entryID)+suffix, nil)
	if err != nil {
		return nil, "", err
	}
	req.Header.Set("Authorization", "Bearer "+c.adminToken)
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, "", &APIError{Status: resp.StatusCode, Message: resp.Status}
	}
	limit := maxBytes
	if limit <= 0 {
		limit = 21 * 1024 * 1024
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return nil, "", err
	}
	if int64(len(data)) > limit {
		return nil, "", fmt.Errorf("cloud media exceeds max size %d", limit)
	}
	ct := resp.Header.Get("Content-Type")
	if ct == "" {
		ct = resp.Header.Get("X-File-Mime")
	}
	return data, ct, nil
}

func (c *Client) doJSON(ctx context.Context, method, pathWithQuery string, body any, dst any) error {
	var reqBody io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return fmt.Errorf("marshal request: %w", err)
		}
		reqBody = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.baseURL+pathWithQuery, reqBody)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+c.adminToken)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	rawResp, err := io.ReadAll(io.LimitReader(resp.Body, 16*1024*1024))
	if err != nil {
		return err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		var errPayload struct {
			Error string `json:"error"`
		}
		msg := string(bytes.TrimSpace(rawResp))
		if json.Unmarshal(rawResp, &errPayload) == nil && errPayload.Error != "" {
			msg = errPayload.Error
		}
		return &APIError{Status: resp.StatusCode, Message: msg}
	}
	if dst != nil && len(rawResp) > 0 {
		if err := json.Unmarshal(rawResp, dst); err != nil {
			return fmt.Errorf("decode response: %w", err)
		}
	}
	return nil
}
