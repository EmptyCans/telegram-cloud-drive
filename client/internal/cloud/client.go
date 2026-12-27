package cloud

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"sync"
	"time"

	"github.com/innboom/telegram-cloud-drive/client/internal/store"
)

type SiteConfig struct {
	Title        string `json:"title"`
	Description  string `json:"description"`
	MaxUploadMiB int    `json:"maxUploadMiB"`
}

type Client struct {
	baseURL    string
	adminToken string
	httpClient *http.Client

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
	return &Client{
		baseURL:    baseURL,
		adminToken: adminToken,
		httpClient: &http.Client{Timeout: 60 * time.Second},
	}
}

func (c *Client) BaseURL() string {
	return c.baseURL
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
	for _, h := range []string{"Content-Type", "Accept", "Range", "If-None-Match"} {
		if v := r.Header.Get(h); v != "" {
			req.Header.Set(h, v)
		}
	}
	client := &http.Client{Timeout: 5 * time.Minute}
	resp, err := client.Do(req)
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

func (c *Client) DeleteEntry(ctx context.Context, id string) (*DeleteResponse, error) {
	var out DeleteResponse
	if err := c.doJSON(ctx, http.MethodDelete, "/api/entries/"+url.PathEscape(id)+"?legacy=skip", nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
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
