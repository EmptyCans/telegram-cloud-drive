package sysopen

import "testing"

func TestParseDeepLink(t *testing.T) {
	dl, ok := ParseDeepLink("tcd://open?id=9e4b5588-517e-4b51-96b2-ff2de5221d86&folder=abc-123&origin=https%3A%2F%2Fstore.y-kh.space%2F")
	if !ok || dl == nil {
		t.Fatal("expected valid deep link")
	}
	if dl.Action != "open" || dl.ID != "9e4b5588-517e-4b51-96b2-ff2de5221d86" || dl.Folder != "abc-123" || dl.Origin != "https://store.y-kh.space" {
		t.Fatalf("unexpected parsed deep link: %+v", dl)
	}

	// Path form tcd://open/<id>
	dl2, ok := ParseDeepLink("TCD://open/9e4b5588-517e-4b51-96b2-ff2de5221d86")
	if !ok || dl2.ID != "9e4b5588-517e-4b51-96b2-ff2de5221d86" {
		t.Fatalf("path form failed: ok=%v dl=%+v", ok, dl2)
	}

	// Reject invalid schemes, missing id, or unsafe characters.
	for _, bad := range []string{
		"",
		"https://store.y-kh.space/admin",
		"tcd://open",
		"tcd://delete?id=abc",
		"tcd://open?id=../etc/passwd",
		"tcd://open?id=foo'bar",
		"tcd://open?id=a;b",
	} {
		if got, ok := ParseDeepLink(bad); ok {
			t.Fatalf("expected %q to be rejected, got %+v", bad, got)
		}
	}

	// FindDeepLinkArg picks out the protocol arg from mixed CLI args.
	found := FindDeepLinkArg([]string{"tcd-desktop.exe", "-minimized", "tcd://open?id=file-42"})
	if found == nil || found.ID != "file-42" {
		t.Fatalf("FindDeepLinkArg failed: %+v", found)
	}
}
