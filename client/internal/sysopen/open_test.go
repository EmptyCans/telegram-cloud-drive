package sysopen

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestParseCustomPlayer(t *testing.T) {
	dir := t.TempDir()
	spacedDir := filepath.Join(dir, "My Player")
	if err := os.MkdirAll(spacedDir, 0o755); err != nil {
		t.Fatal(err)
	}
	fakeExe := filepath.Join(spacedDir, "PotPlayerMini64.exe")
	if err := os.WriteFile(fakeExe, []byte("stub"), 0o755); err != nil {
		t.Fatal(err)
	}

	// Unquoted path containing spaces
	exe, args, err := ParseCustomPlayer(fakeExe)
	if err != nil {
		t.Fatalf("unquoted spaced path failed: %v", err)
	}
	if exe != fakeExe || len(args) != 0 {
		t.Fatalf("got exe=%q args=%v, want %q []", exe, args, fakeExe)
	}

	// Quoted path with extra flags
	exe, args, err = ParseCustomPlayer(`"` + fakeExe + `" --ontop --volume=80`)
	if err != nil {
		t.Fatalf("quoted path with args failed: %v", err)
	}
	if exe != fakeExe || len(args) != 2 || args[0] != "--ontop" || args[1] != "--volume=80" {
		t.Fatalf("got exe=%q args=%v", exe, args)
	}

	// Empty returns empty without error
	exe, args, err = ParseCustomPlayer("   ")
	if err != nil || exe != "" || len(args) != 0 {
		t.Fatalf("empty parse got exe=%q args=%v err=%v", exe, args, err)
	}

	// Missing path returns error
	if _, _, err := ParseCustomPlayer(filepath.Join(dir, "nope.exe")); err == nil {
		t.Fatal("expected error for missing executable")
	}

	// Directory returns error
	if _, _, err := ParseCustomPlayer(spacedDir); err == nil {
		t.Fatal("expected error for directory path")
	}

	// Unclosed quote returns error
	if _, _, err := ParseCustomPlayer(`"` + fakeExe); err == nil {
		t.Fatal("expected error for unclosed quote")
	}
}

func TestIsStreamCapablePlayerFiltersUWPAndShellHosts(t *testing.T) {
	for _, rejected := range []string{
		"",
		`C:\Program Files\WindowsApps\Microsoft.ZuneVideo_1.0\Video.UI.exe`,
		`C:\Windows\System32\ApplicationFrameHost.exe`,
		`C:\Windows\System32\OpenWith.exe`,
		`C:\Windows\explorer.exe`,
		`C:\Windows\System32\rundll32.exe`,
	} {
		if IsStreamCapablePlayer(rejected) {
			t.Fatalf("expected %q to be rejected as stream-capable player", rejected)
		}
	}
}

func TestSanitizeFilename(t *testing.T) {
	if got := SanitizeFilename(`a/b/c:foo*bar?.pdf`); got != "c_foo_bar_.pdf" {
		t.Fatalf("got %q", got)
	}
	if got := SanitizeFilename("CON.txt"); got != "_CON.txt" {
		t.Fatalf("reserved device name got %q", got)
	}
	longName := strings.Repeat("电影", 80) + ".mkv"
	got := SanitizeFilename(longName)
	if !strings.HasSuffix(got, ".mkv") {
		t.Fatalf("extension not preserved: %q", got)
	}
	if len([]rune(got)) > 120 {
		t.Fatalf("sanitized name too long: %d runes", len([]rune(got)))
	}
}

func TestBlockedExecutableExtensionAndMarkOfTheWeb(t *testing.T) {
	for _, dangerous := range []string{
		"installer.EXE",
		"script.bat",
		"deploy.ps1",
		"dropper.cmd...",
		"shortcut.lnk   ",
		"payload.js",
		"archive.msi:$DATA",
		`C:\Temp\autorun.hta`,
	} {
		if _, blocked := BlockedExecutableExtension(dangerous); !blocked {
			t.Fatalf("expected %q to be blocked as dangerous executable", dangerous)
		}
		if err := OpenFileWithDefaultApp(dangerous); err == nil {
			t.Fatalf("expected OpenFileWithDefaultApp(%q) to refuse execution", dangerous)
		}
	}

	for _, safe := range []string{"report.pdf", "notes.txt", "slides.pptx", "movie.mkv", "photo.png"} {
		if ext, blocked := BlockedExecutableExtension(safe); blocked {
			t.Fatalf("expected %q to be allowed, got blocked ext %q", safe, ext)
		}
	}

	if runtime.GOOS == "windows" {
		sample := filepath.Join(t.TempDir(), "downloaded.docx")
		if err := os.WriteFile(sample, []byte("docx-bytes"), 0o644); err != nil {
			t.Fatal(err)
		}
		MarkFileFromInternet(sample)
		if ads, err := os.ReadFile(sample + ":Zone.Identifier"); err == nil {
			if !strings.Contains(string(ads), "ZoneId=3") {
				t.Fatalf("expected ZoneId=3 in Zone.Identifier ADS, got %q", string(ads))
			}
		}
	}
}
