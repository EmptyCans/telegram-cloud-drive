package tg

import (
	"testing"
)

func TestMatchProxyBypassList(t *testing.T) {
	cases := []struct {
		name   string
		host   string
		port   string
		list   string
		sep    string
		expect bool
	}{
		{"exact match", "drive.example.com", "443", "drive.example.com,localhost", ",", true},
		{"subdomain suffix", "api.example.com", "", ".example.com", ",", true},
		{"windows wildcard", "192.168.1.50", "8788", "localhost;127.*;192.168.*;<local>", ";", true},
		{"windows local token plain host", "intranet-nas", "", "<local>", ";", true},
		{"windows local token dotted host", "worker.dev", "", "<local>", ";", false},
		{"host port match", "127.0.0.1", "8788", "127.0.0.1:8788", ",", true},
		{"host port mismatch", "127.0.0.1", "9000", "127.0.0.1:8788", ",", false},
		{"star all", "anything.org", "", "*", ",", true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := matchProxyBypassList(tc.host, tc.port, tc.list, tc.sep)
			if got != tc.expect {
				t.Fatalf("matchProxyBypassList(%q, %q, %q, %q) = %v, want %v",
					tc.host, tc.port, tc.list, tc.sep, got, tc.expect)
			}
		})
	}
}

func TestResolveProxyURLForTarget_NoProxyEnv(t *testing.T) {
	t.Setenv("HTTP_PROXY", "http://127.0.0.1:7890")
	t.Setenv("NO_PROXY", "workers.dev,localhost")

	proxyURL, src := ResolveProxyURLForTarget("auto", "https://my-drive.workers.dev")
	if proxyURL != "" || src != "bypass" {
		t.Fatalf("expected bypass for workers.dev, got url=%q src=%q", proxyURL, src)
	}

	proxyURL2, src2 := ResolveProxyURLForTarget("auto", "https://drive.custom-domain.com")
	if proxyURL2 != "http://127.0.0.1:7890" || src2 != "env:HTTP_PROXY" {
		t.Fatalf("expected env proxy for custom-domain.com, got url=%q src=%q", proxyURL2, src2)
	}

	// Explicit manual proxy must NOT be overridden by NO_PROXY
	proxyURL3, src3 := ResolveProxyURLForTarget("http://127.0.0.1:7897", "https://my-drive.workers.dev")
	if proxyURL3 != "http://127.0.0.1:7897" || src3 != "config" {
		t.Fatalf("expected manual config proxy to stay active, got url=%q src=%q", proxyURL3, src3)
	}
}

func TestBuildDialer_HTTPSProxyValid(t *testing.T) {
	dialer, err := BuildDialer("https://user:pass@proxy.example.com:8443")
	if err != nil || dialer == nil {
		t.Fatalf("BuildDialer https failed: err=%v dialer=%v", err, dialer)
	}
}
