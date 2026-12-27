package sysopen

import (
	"net/url"
	"strings"
)

const ProtocolScheme = "tcd"

// DeepLink represents a parsed tcd:// deep link passed from the web UI.
type DeepLink struct {
	Action string // e.g. "open"
	ID     string // target entry UUID
	Folder string // optional parent folder UUID
	Origin string // optional cloud web origin (https://...)
}

// ParseDeepLink validates and parses a tcd:// URL such as:
//   tcd://open?id=<entry_id>&folder=<parent_id>&origin=https%3A%2F%2Fdrive.example.com
func ParseDeepLink(raw string) (*DeepLink, bool) {
	trimmed := strings.TrimSpace(strings.Trim(raw, `"`))
	if trimmed == "" {
		return nil, false
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return nil, false
	}
	if !strings.EqualFold(u.Scheme, ProtocolScheme) {
		return nil, false
	}

	action := strings.ToLower(strings.TrimSpace(u.Host))
	if action == "" {
		action = strings.ToLower(strings.Trim(strings.TrimSpace(u.Path), "/"))
	}
	if action == "" {
		action = "open"
	}
	if action != "open" {
		return nil, false
	}

	q := u.Query()
	id := strings.TrimSpace(q.Get("id"))
	if id == "" {
		// Also accept tcd://open/<id>
		p := strings.Trim(u.Path, "/")
		if p != "" && !strings.Contains(p, "/") {
			id = p
		}
	}
	if !isSafeEntryID(id) {
		return nil, false
	}

	folder := strings.TrimSpace(q.Get("folder"))
	if folder != "" && !isSafeEntryID(folder) {
		folder = ""
	}

	origin := strings.TrimRight(strings.TrimSpace(q.Get("origin")), "/")
	if origin != "" && !strings.HasPrefix(origin, "http://") && !strings.HasPrefix(origin, "https://") {
		origin = ""
	}

	return &DeepLink{
		Action: action,
		ID:     id,
		Folder: folder,
		Origin: origin,
	}, true
}

// FindDeepLinkArg returns the first valid tcd:// deep link found in a CLI argument slice.
func FindDeepLinkArg(args []string) *DeepLink {
	for _, arg := range args {
		if dl, ok := ParseDeepLink(arg); ok {
			return dl
		}
	}
	return nil
}

func isSafeEntryID(s string) bool {
	if len(s) == 0 || len(s) > 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' {
			continue
		}
		return false
	}
	return true
}
