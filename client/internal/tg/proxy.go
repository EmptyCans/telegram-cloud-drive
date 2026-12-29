package tg

import (
	"bufio"
	"context"
	"crypto/tls"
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

// ResolveProxyURLForTarget resolves the proxy URL and honors NO_PROXY / Windows ProxyOverride
// bypass lists when using automatic (environment or OS system) proxy detection.
func ResolveProxyURLForTarget(configured, targetURL string) (resolved string, source string) {
	resolved, source = ResolveProxyURL(configured)
	if resolved == "" || source == "config" || source == "direct" {
		return resolved, source
	}
	u, err := url.Parse(strings.TrimSpace(targetURL))
	if err != nil || u.Hostname() == "" {
		return resolved, source
	}
	host := strings.ToLower(u.Hostname())
	port := u.Port()
	for _, envKey := range []string{"NO_PROXY", "no_proxy"} {
		if raw := strings.TrimSpace(os.Getenv(envKey)); raw != "" && matchProxyBypassList(host, port, raw, ",") {
			return "", "bypass"
		}
	}
	if source == "system" {
		if override := strings.TrimSpace(detectOSSystemProxyBypass()); override != "" && matchProxyBypassList(host, port, override, ";") {
			return "", "bypass"
		}
	}
	return resolved, source
}

func matchProxyBypassList(host, port, rawList, sep string) bool {
	for _, token := range strings.Split(rawList, sep) {
		pat := strings.ToLower(strings.TrimSpace(token))
		if pat == "" {
			continue
		}
		if pat == "*" {
			return true
		}
		if pat == "<local>" {
			if !strings.Contains(host, ".") || host == "localhost" {
				return true
			}
			if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
				return true
			}
			continue
		}
		if h, p, err := net.SplitHostPort(pat); err == nil && h != "" {
			if port != "" && p != port {
				continue
			}
			pat = strings.Trim(h, "[]")
		} else {
			pat = strings.Trim(pat, "[]")
		}
		if strings.Contains(pat, "*") {
			if wildcardMatchHost(pat, host) {
				return true
			}
			continue
		}
		if strings.HasPrefix(pat, ".") {
			if host == pat[1:] || strings.HasSuffix(host, pat) {
				return true
			}
			continue
		}
		if host == pat || strings.HasSuffix(host, "."+pat) {
			return true
		}
	}
	return false
}

func wildcardMatchHost(pattern, s string) bool {
	parts := strings.Split(pattern, "*")
	if len(parts) == 1 {
		return pattern == s
	}
	if !strings.HasPrefix(s, parts[0]) {
		return false
	}
	s = s[len(parts[0]):]
	for i := 1; i < len(parts)-1; i++ {
		idx := strings.Index(s, parts[i])
		if idx < 0 {
			return false
		}
		s = s[idx+len(parts[i]):]
	}
	return strings.HasSuffix(s, parts[len(parts)-1])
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
		isTLS := strings.EqualFold(u.Scheme, "https")
		proxyHost := u.Hostname()
		if proxyHost == "" {
			return nil, fmt.Errorf("proxy URL %q missing host", rawURL)
		}
		proxyPort := u.Port()
		if proxyPort == "" {
			if isTLS {
				proxyPort = "443"
			} else {
				proxyPort = "80"
			}
		}
		proxyAddr := net.JoinHostPort(proxyHost, proxyPort)
		var proxyAuth string
		if u.User != nil {
			pwd, _ := u.User.Password()
			creds := base64.StdEncoding.EncodeToString([]byte(u.User.Username() + ":" + pwd))
			proxyAuth = "Basic " + creds
		}
		return func(ctx context.Context, network, addr string) (net.Conn, error) {
			rawConn, err := baseDialer.DialContext(ctx, "tcp", proxyAddr)
			if err != nil {
				return nil, fmt.Errorf("dial %s proxy %s: %w", u.Scheme, proxyAddr, err)
			}
			conn := rawConn
			if isTLS {
				tlsConn := tls.Client(rawConn, &tls.Config{
					ServerName: proxyHost,
					MinVersion: tls.VersionTLS12,
				})
				if err := tlsConn.HandshakeContext(ctx); err != nil {
					_ = rawConn.Close()
					return nil, fmt.Errorf("tls handshake with https proxy %s: %w", proxyAddr, err)
				}
				conn = tlsConn
			}
			if dl, ok := ctx.Deadline(); ok {
				_ = conn.SetDeadline(dl)
			} else {
				_ = conn.SetDeadline(time.Now().Add(15 * time.Second))
			}
			stopCancel := context.AfterFunc(ctx, func() {
				_ = conn.SetDeadline(time.Now())
			})
			defer stopCancel()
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
