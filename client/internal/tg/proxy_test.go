package tg

import (
	"bufio"
	"context"
	"io"
	"net"
	"strings"
	"testing"
)

func TestChannelIDConversion(t *testing.T) {
	chID, err := ChannelIDFromChatID(-1001234567890)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if chID != 1234567890 {
		t.Fatalf("expected 1234567890, got %d", chID)
	}
	if got := ChatIDFromChannelID(chID); got != -1001234567890 {
		t.Fatalf("expected -1001234567890, got %d", got)
	}
	if _, err := ChannelIDFromChatID(-12345); err == nil {
		t.Fatal("expected error for non -100 negative id")
	}
}

func TestBuildDialerValidation(t *testing.T) {
	for _, valid := range []string{"", "socks5://127.0.0.1:1080", "socks5://u:p@127.0.0.1:1080", "http://127.0.0.1:7890"} {
		if _, err := BuildDialer(valid); err != nil {
			t.Fatalf("BuildDialer(%q) unexpected err: %v", valid, err)
		}
	}
	if _, err := BuildDialer("ftp://127.0.0.1:21"); err == nil {
		t.Fatal("expected error for unsupported scheme")
	}
}

func TestHTTPConnectProxyDialer(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	var seenRequestLine string
	done := make(chan struct{})
	go func() {
		defer close(done)
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		br := bufio.NewReader(conn)
		line, _ := br.ReadString('\n')
		seenRequestLine = strings.TrimSpace(line)
		for {
			h, err := br.ReadString('\n')
			if err != nil || strings.TrimSpace(h) == "" {
				break
			}
		}
		_, _ = conn.Write([]byte("HTTP/1.1 200 Connection Established\r\n\r\nPING"))
		buf := make([]byte, 4)
		_, _ = io.ReadFull(br, buf)
	}()

	dialer, err := BuildDialer("http://" + ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	c, err := dialer(context.Background(), "tcp", "149.154.167.50:443")
	if err != nil {
		t.Fatalf("dial through http proxy failed: %v", err)
	}
	defer c.Close()

	buf := make([]byte, 4)
	if _, err := io.ReadFull(c, buf); err != nil {
		t.Fatalf("read tunneled data: %v", err)
	}
	if string(buf) != "PING" {
		t.Fatalf("expected PING, got %q", string(buf))
	}
	_, _ = c.Write([]byte("PONG"))
	<-done
	if seenRequestLine != "CONNECT 149.154.167.50:443 HTTP/1.1" {
		t.Fatalf("unexpected CONNECT line: %q", seenRequestLine)
	}
}

func TestParseWindowsProxyServer(t *testing.T) {
	cases := map[string]string{
		"127.0.0.1:7890":                                                "http://127.0.0.1:7890",
		"http://127.0.0.1:7897":                                         "http://127.0.0.1:7897",
		"http=127.0.0.1:7890;https=127.0.0.1:7890":                      "http://127.0.0.1:7890",
		"http=127.0.0.1:10809;https=127.0.0.1:10809;socks=127.0.0.1:10808": "socks5://127.0.0.1:10808",
		"":                                                              "",
	}
	for input, want := range cases {
		if got := parseWindowsProxyServer(input); got != want {
			t.Fatalf("parseWindowsProxyServer(%q) = %q, want %q", input, got, want)
		}
	}
}
