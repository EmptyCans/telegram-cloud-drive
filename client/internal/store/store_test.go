package store

import (
	"context"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestQueryEntriesMultibyteUTF8SearchAndTagNotCorrupted(t *testing.T) {
	st, err := Open(filepath.Join(t.TempDir(), "mirror.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	// 12-rune Chinese tag = 36 UTF-8 bytes (> 24 bytes, <= 24 runes).
	chineseTag := "重要项目年度归档资料合集"
	// 50-rune Chinese file name = 150 UTF-8 bytes (> 120 bytes, <= 120 runes).
	longChineseStem := strings.Repeat("云端同步架构设计文档", 5)
	fileName := longChineseStem + ".md"
	size := int64(128)

	err = st.ApplySyncBatch(context.Background(), []Entry{
		{
			ID:          "00000000-0000-0000-0000-000000000101",
			Kind:        "file",
			Name:        fileName,
			Size:        &size,
			Tags:        []string{chineseTag},
			StorageMode: "direct",
			SyncSeq:     2,
			CreatedAt:   "2026-12-28T00:00:00Z",
		},
	}, 2, "", 2, "2026-12-28T00:00:00Z")
	if err != nil {
		t.Fatal(err)
	}

	// Filtering by >24-byte (<=24-rune) Chinese tag must match cleanly.
	byTag, err := st.QueryEntries(context.Background(), QueryOptions{Tag: chineseTag, Recursive: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(byTag.Entries) != 1 {
		t.Fatalf("expected 1 match for 12-rune Chinese tag, got %d", len(byTag.Entries))
	}

	// Searching by >120-byte (<=120-rune) Chinese query must match cleanly.
	byQuery, err := st.QueryEntries(context.Background(), QueryOptions{Query: longChineseStem, Recursive: true})
	if err != nil {
		t.Fatal(err)
	}
	if len(byQuery.Entries) != 1 {
		t.Fatalf("expected 1 match for 50-rune Chinese query, got %d", len(byQuery.Entries))
	}

	// Truncating an over-limit mixed ASCII + multibyte string must always remain valid UTF-8 on rune boundaries.
	overLimit := "a" + strings.Repeat("中", 30)
	truncated := truncateRunes(overLimit, 24)
	if !utf8.ValidString(truncated) || len([]rune(truncated)) != 24 {
		t.Fatalf("expected valid 24-rune UTF-8 string, got valid=%v runes=%d", utf8.ValidString(truncated), len([]rune(truncated)))
	}
}
