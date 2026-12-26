package tg

import (
	"bufio"
	"context"
	"encoding/base64"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/gotd/td/telegram/dcs"
	"golang.org/x/net/proxy"
)

// ResolveProxyURL returns the effective proxy URL and its source ("config", "env", "system", "direct").
// Empty or "auto" triggers automatic detection (env vars -> OS system proxy); "direct"/"none" forces direct.
func ResolveProxyURL(configured string) (resolved string, source string) {
	v := strings.TrimSpace(configured)
	switch strings.ToLower(v) {
	case "direct", "none":
		return "", "direct"
	case "", "auto":
		for _, envKey := range []string{"ALL_PROXY", "all_proxy", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"} {
			if ev := strings.TrimSpace(os.Getenv(envKey)); ev != "" {
				return normalizeProxyURL(ev), "env:" + envKey
			}
		}
		if sys := detectOSSystemProxy(); sys != "" {
			return sys, "system"
		}
		return "", "direct"
	default:
		return normalizeProxyURL(v), "config"
	}
}

func normalizeProxyURL(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	if !strings.Contains(raw, "://") {
		return "http://" + raw
	}
	return raw
}

// parseWindowsProxyServer converts Windows Internet Settings ProxyServer strings
// (e.g. "127.0.0.1:7890" or "http=127.0.0.1:7890;https=127.0.0.1:7890;socks=127.0.0.1:10808")
// into a standard proxy URL.
func parseWindowsProxyServer(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	if !strings.Contains(raw, "=") {
		return normalizeProxyURL(raw)
	}
	byProto := make(map[string]string)
	for _, part := range strings.Split(raw, ";") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		k, v, ok := strings.Cut(part, "=")
		if !ok {
			continue
		}
		k = strings.ToLower(strings.TrimSpace(k))
		v = strings.TrimSpace(v)
		if v != "" {
			byProto[k] = v
		}
	}
	if v := byProto["socks"]; v != "" {
		if !strings.Contains(v, "://") {
			return "socks5://" + v
		}
		return v
	}
	if v := byProto["socks5"]; v != "" {
		if !strings.Contains(v, "://") {
			return "socks5://" + v
		}
		return v
	}
	if v := byProto["https"]; v != "" {
		return normalizeProxyURL(v)
	}
	if v := byProto["http"]; v != "" {
		return normalizeProxyURL(v)
	}
	return ""
}

// BuildDialer returns a dcs.DialFunc supporting direct TCP, SOCKS5, and HTTP CONNECT proxies.
func BuildDialer(rawURL string) (dcs.DialFunc, error) {
	baseDialer := &net.Dialer{
		Timeout:   10 * time.Second,
		KeepAlive: 30 * time.Second,
	}
	rawURL = strings.TrimSpace(rawURL)
	if rawURL == "" {
		return baseDialer.DialContext, nil
	}
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, fmt.Errorf("invalid proxy URL %q: %w", rawURL, err)
	}
	switch strings.ToLower(u.Scheme) {
	case "socks5", "socks5h":
		var auth *proxy.Auth
		if u.User != nil {
			pwd, _ := u.User.Password()
			auth = &proxy.Auth{
				User:     u.User.Username(),
				Password: pwd,
			}
		}
		socksDialer, err := proxy.SOCKS5("tcp", u.Host, auth, baseDialer)
		if err != nil {
			return nil, fmt.Errorf("create socks5 dialer: %w", err)
		}
		if ctxDialer, ok := socksDialer.(proxy.ContextDialer); ok {
			return ctxDialer.DialContext, nil
		}
		return func(_ context.Context, network, addr string) (net.Conn, error) {
			return socksDialer.Dial(network, addr)
		}, nil

	case "http", "https":
		proxyAddr := u.Host
		if proxyAddr == "" {
			return nil, fmt.Errorf("proxy URL %q missing host", rawURL)
		}
		var proxyAuth string
		if u.User != nil {
			pwd, _ := u.User.Password()
			creds := base64.StdEncoding.EncodeToString([]byte(u.User.Username() + ":" + pwd))
			proxyAuth = "Basic " + creds
		}
		return func(ctx context.Context, network, addr string) (net.Conn, error) {
			conn, err := baseDialer.DialContext(ctx, "tcp", proxyAddr)
			if err != nil {
				return nil, fmt.Errorf("dial http proxy %s: %w", proxyAddr, err)
			}
			if dl, ok := ctx.Deadline(); ok {
				_ = conn.SetDeadline(dl)
			} else {
				_ = conn.SetDeadline(time.Now().Add(15 * time.Second))
			}
			var reqBuf strings.Builder
			fmt.Fprintf(&reqBuf, "CONNECT %s HTTP/1.1\r\nHost: %s\r\n", addr, addr)
			if proxyAuth != "" {
				fmt.Fprintf(&reqBuf, "Proxy-Authorization: %s\r\n", proxyAuth)
			}
			reqBuf.WriteString("Proxy-Connection: Keep-Alive\r\n\r\n")
			if _, err := conn.Write([]byte(reqBuf.String())); err != nil {
				_ = conn.Close()
				return nil, fmt.Errorf("write CONNECT to %s: %w", proxyAddr, err)
			}
			br := bufio.NewReader(conn)
			dummyReq := &http.Request{Method: http.MethodConnect}
			resp, err := http.ReadResponse(br, dummyReq)
			if err != nil {
				_ = conn.Close()
				return nil, fmt.Errorf("read CONNECT response from %s: %w", proxyAddr, err)
			}
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				_ = conn.Close()
				return nil, fmt.Errorf("http proxy %s rejected CONNECT %s: %s", proxyAddr, addr, resp.Status)
			}
			_ = conn.SetDeadline(time.Time{})
			if br.Buffered() > 0 {
				return &bufferedConn{Conn: conn, r: br}, nil
			}
			return conn, nil
		}, nil

	default:
		return nil, fmt.Errorf("unsupported proxy scheme %q (use socks5:// or http://)", u.Scheme)
	}
}

type bufferedConn struct {
	net.Conn
	r *bufio.Reader
}

func (c *bufferedConn) Read(p []byte) (int, error) {
	return c.r.Read(p)
}
