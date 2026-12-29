package store

import (
	"context"
	"path/filepath"
	"strings"
	"sync"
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

func TestStorePhysicalTombstonePurgeSortingAndConcurrentReads(t *testing.T) {
	ctx := context.Background()
	st, err := Open(filepath.Join(t.TempDir(), "mirror.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	sz := int64(512)
	err = st.ApplySyncBatch(ctx, []Entry{
		{ID: "f-b", Kind: "file", Name: "b.txt", Size: &sz, StorageMode: "direct", SyncSeq: 1, CreatedAt: "2026-12-28T00:00:00Z"},
		{ID: "d-z", Kind: "folder", Name: "zeta", StorageMode: "direct", SyncSeq: 2, CreatedAt: "2026-12-28T00:00:01Z"},
		{ID: "f-a", Kind: "file", Name: "A.txt", Size: &sz, StorageMode: "direct", SyncSeq: 3, CreatedAt: "2026-12-28T00:00:02Z"},
	}, 3, "", 3, "2026-12-28T00:00:02Z")
	if err != nil {
		t.Fatal(err)
	}

	children, err := st.ListChildren(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(children) != 3 || children[0].ID != "d-z" || children[1].ID != "f-a" || children[2].ID != "f-b" {
		t.Fatalf("unexpected sorted children order: %+v", children)
	}

	// Soft-deleted tombstone from cloud must physically delete the row from local mirror SQLite.
	deletedAt := "2026-12-28T01:00:00Z"
	if err := st.ApplySyncBatch(ctx, []Entry{
		{ID: "f-b", Kind: "file", Name: "b.txt", SyncSeq: 4, CreatedAt: "2026-12-28T00:00:00Z", DeletedAt: &deletedAt},
	}, 4, "", 4, "2026-12-28T01:00:00Z"); err != nil {
		t.Fatal(err)
	}

	var rawCount int
	if err := st.readDB.QueryRowContext(ctx, `SELECT COUNT(*) FROM entries`).Scan(&rawCount); err != nil {
		t.Fatal(err)
	}
	if rawCount != 2 {
		t.Fatalf("expected physical deletion to leave 2 total rows in entries, got %d", rawCount)
	}

	// Verify concurrent WAL reads via readDB pool while writeDB applies sync batches.
	var wg sync.WaitGroup
	wg.Add(5)
	go func() {
		defer wg.Done()
		for i := 0; i < 20; i++ {
			seq := int64(10 + i)
			_ = st.ApplySyncBatch(ctx, []Entry{
				{ID: "f-a", Kind: "file", Name: "A.txt", Size: &sz, StorageMode: "direct", SyncSeq: seq, CreatedAt: "2026-12-28T00:00:02Z"},
			}, seq, "", seq, "2026-12-28T02:00:00Z")
		}
	}()
	for r := 0; r < 4; r++ {
		go func() {
			defer wg.Done()
			for i := 0; i < 30; i++ {
				if _, qerr := st.QueryEntries(ctx, QueryOptions{Limit: 20}); qerr != nil {
					t.Errorf("concurrent QueryEntries failed: %v", qerr)
					return
				}
			}
		}()
	}
	wg.Wait()
}
