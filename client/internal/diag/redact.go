package diag

import (
	"crypto/sha256"
	"encoding/hex"
	"net/url"
	"path/filepath"
	"strings"
)

// RedactProxyURL strips any embedded username/password credentials from a proxy URL.
func RedactProxyURL(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "direct" || trimmed == "auto" {
		return trimmed
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Scheme == "" {
		if at := strings.LastIndex(trimmed, "@"); at >= 0 {
			if idx := strings.Index(trimmed, "://"); idx >= 0 && idx+3 < at {
				return trimmed[:idx+3] + trimmed[at+1:]
			}
			return trimmed[at+1:]
		}
		return trimmed
	}
	u.User = nil
	u.RawQuery = ""
	u.Fragment = ""
	return u.String()
}

// ScrubSensitiveText removes bot tokens, bearer tokens, and ephemeral stream query tokens from error/detail strings.
func ScrubSensitiveText(s string) string {
	if s == "" {
		return ""
	}
	out := s
	// Redact Telegram Bot API path tokens: /bot123456:ABC-DEF.../
	for {
		idx := strings.Index(out, "/bot")
		if idx < 0 {
			break
		}
		rest := out[idx+4:]
		slash := strings.IndexAny(rest, "/ \t\r\n\"'")
		colon := strings.IndexByte(rest, ':')
		if colon > 0 && (slash < 0 || colon < slash) {
			end := len(out)
			if slash >= 0 {
				end = idx + 4 + slash
			}
			out = out[:idx] + "/[redacted-bot]" + out[end:]
		} else {
			break
		}
	}
	for _, key := range []string{"st=", "token=", "admin_token="} {
		for {
			idx := strings.Index(out, key)
			if idx < 0 {
				break
			}
			valStart := idx + len(key)
			if strings.HasPrefix(out[valStart:], "[redacted]") {
				// Advance past already redacted marker by breaking out if no other raw value exists.
				nextIdx := strings.Index(out[valStart+10:], key)
				if nextIdx < 0 {
					break
				}
				idx = valStart + 10 + nextIdx
				valStart = idx + len(key)
			}
			end := strings.IndexAny(out[valStart:], "& \t\r\n\"'")
			if end < 0 {
				out = out[:valStart] + "[redacted]"
				break
			}
			out = out[:valStart] + "[redacted]" + out[valStart+end:]
		}
	}
	if len(out) > 600 {
		out = out[:600] + "…"
	}
	return out
}

// AnonymizeFileName deterministically hashes a filename while preserving its safe extension for format debugging.
func AnonymizeFileName(name, salt string) string {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return ""
	}
	ext := strings.ToLower(filepath.Ext(trimmed))
	if len(ext) > 10 || strings.ContainsAny(ext, "/\\ \t") {
		ext = ""
	}
	h := sha256.Sum256([]byte(salt + "|" + trimmed))
	shortHex := hex.EncodeToString(h[:3])
	return "[file_" + shortHex + ext + "]"
}
