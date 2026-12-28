package sysopen

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"unicode"
)

// ParseCustomPlayer parses a user-configured external player setting into an
// executable path and optional extra command-line arguments.
//
// It handles both unquoted paths containing spaces (e.g.
// `C:\Program Files\DAUM\PotPlayer\PotPlayerMini64.exe`) and quoted executable
// paths followed by extra flags (e.g. `"C:\Program Files\mpv\mpv.exe" --ontop`).
func ParseCustomPlayer(raw string) (string, []string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil, nil
	}

	// Fast path: the entire value is a direct path to an existing file (handles unquoted spaces
	// or a single properly matched outer-quoted path).
	var candidate string
	if !strings.Contains(trimmed, `"`) {
		candidate = trimmed
	} else if len(trimmed) >= 2 && strings.HasPrefix(trimmed, `"`) && strings.HasSuffix(trimmed, `"`) && !strings.Contains(trimmed[1:len(trimmed)-1], `"`) {
		candidate = trimmed[1 : len(trimmed)-1]
	}
	if candidate != "" {
		if info, err := os.Stat(candidate); err == nil {
			if info.IsDir() {
				return "", nil, fmt.Errorf("外部播放器路径是目录而非可执行文件: %s", candidate)
			}
			abs, _ := filepath.Abs(candidate)
			if abs != "" {
				return abs, nil, nil
			}
			return candidate, nil, nil
		}
	}

	tokens, err := splitCommandLine(trimmed)
	if err != nil {
		return "", nil, err
	}
	if len(tokens) == 0 {
		return "", nil, nil
	}
	exe := tokens[0]
	extra := tokens[1:]

	if info, err := os.Stat(exe); err == nil {
		if info.IsDir() {
			return "", nil, fmt.Errorf("外部播放器路径是目录而非可执行文件: %s", exe)
		}
		abs, _ := filepath.Abs(exe)
		if abs != "" {
			exe = abs
		}
		return exe, extra, nil
	}

	if resolved, err := exec.LookPath(exe); err == nil {
		return resolved, extra, nil
	}

	return "", nil, fmt.Errorf("找不到指定的外部播放器可执行文件: %s", exe)
}

func splitCommandLine(input string) ([]string, error) {
	var args []string
	var cur strings.Builder
	inQuote := false
	hasToken := false

	for _, r := range input {
		switch {
		case r == '"':
			inQuote = !inQuote
			hasToken = true
		case unicode.IsSpace(r) && !inQuote:
			if hasToken {
				args = append(args, cur.String())
				cur.Reset()
				hasToken = false
			}
		default:
			cur.WriteRune(r)
			hasToken = true
		}
	}
	if inQuote {
		return nil, errors.New("外部播放器命令引号未闭合")
	}
	if hasToken {
		args = append(args, cur.String())
	}
	return args, nil
}

// IsStreamCapablePlayer reports whether an associated executable path looks like
// a regular desktop application capable of receiving an HTTP stream URL via CLI.
func IsStreamCapablePlayer(exePath string) bool {
	trimmed := strings.TrimSpace(exePath)
	if trimmed == "" {
		return false
	}
	lower := strings.ToLower(filepath.ToSlash(trimmed))
	// Sandboxed Windows UWP / Store apps (e.g. Microsoft Media Player / Movies & TV)
	// cannot reliably be spawned via exec.Command with a raw HTTP stream URL.
	if strings.Contains(lower, "/windowsapps/") {
		return false
	}
	base := strings.ToLower(filepath.Base(trimmed))
	switch base {
	case "", ".", "..",
		"applicationframehost.exe",
		"openwith.exe",
		"explorer.exe",
		"rundll32.exe",
		"shell32.dll",
		"systemsettings.exe",
		"cmd.exe",
		"powershell.exe",
		"pwsh.exe",
		"wscript.exe",
		"cscript.exe",
		"hh.exe":
		return false
	}
	if runtime.GOOS == "windows" {
		if info, err := os.Stat(trimmed); err != nil || info.IsDir() {
			return false
		}
	}
	return true
}

// LaunchPlayer starts an external player process with the given URL and extra args
// without blocking the caller.
func LaunchPlayer(exe string, extraArgs []string, targetURL string) error {
	args := make([]string, 0, len(extraArgs)+1)
	args = append(args, extraArgs...)
	args = append(args, targetURL)
	cmd := exec.Command(exe, args...)
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("启动外部播放器失败: %w", err)
	}
	go func() { _ = cmd.Wait() }()
	return nil
}

// SanitizeFilename produces a safe single-segment filename preserving the original extension.
func SanitizeFilename(name string) string {
	cleaned := strings.TrimSpace(filepath.Base(strings.ReplaceAll(name, "\\", "/")))
	if cleaned == "" || cleaned == "." || cleaned == ".." {
		return "file"
	}
	var b strings.Builder
	b.Grow(len(cleaned))
	for _, r := range cleaned {
		if r < 0x20 || strings.ContainsRune(`<>:"/\|?*`, r) {
			b.WriteByte('_')
		} else {
			b.WriteRune(r)
		}
	}
	out := strings.TrimRight(strings.TrimSpace(b.String()), ". ")
	if out == "" {
		return "file"
	}
	ext := filepath.Ext(out)
	stem := strings.TrimSuffix(out, ext)
	if isWindowsReservedName(stem) {
		out = "_" + out
		stem = "_" + stem
	}
	// Keep filename comfortably under Windows MAX_PATH segments.
	const maxRunes = 120
	if runes := []rune(out); len(runes) > maxRunes {
		extRunes := []rune(ext)
		if len(extRunes) < 24 {
			stemRunes := []rune(stem)
			keep := maxRunes - len(extRunes)
			if keep < 1 {
				keep = 1
			}
			if len(stemRunes) > keep {
				stemRunes = stemRunes[:keep]
			}
			out = strings.TrimRight(string(stemRunes), ". ") + string(extRunes)
		} else {
			out = string(runes[:maxRunes])
		}
	}
	return out
}

func isWindowsReservedName(stem string) bool {
	switch strings.ToUpper(strings.TrimSpace(stem)) {
	case "CON", "PRN", "AUX", "NUL",
		"COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
		"LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9":
		return true
	default:
		return false
	}
}

var blockedExecutableExts = map[string]struct{}{
	".app":               {},
	".appx":              {},
	".bat":               {},
	".cmd":               {},
	".com":               {},
	".command":           {},
	".cpl":               {},
	".desktop":           {},
	".diagcab":           {},
	".exe":               {},
	".gadget":            {},
	".hta":               {},
	".inf":               {},
	".jar":               {},
	".js":                {},
	".jse":               {},
	".library-ms":        {},
	".lnk":               {},
	".msc":               {},
	".msi":               {},
	".msix":              {},
	".msp":               {},
	".pif":               {},
	".ps1":               {},
	".psd1":              {},
	".psm1":              {},
	".reg":               {},
	".scf":               {},
	".scr":               {},
	".sct":               {},
	".settingcontent-ms": {},
	".sh":                {},
	".url":               {},
	".vbe":               {},
	".vbs":               {},
	".wsf":               {},
	".wsh":               {},
}

// BlockedExecutableExtension reports whether nameOrPath carries a dangerous
// executable, script, installer, or shortcut extension that must not be
// directly invoked via ShellExecute / OS default open handlers.
func BlockedExecutableExtension(nameOrPath string) (string, bool) {
	cleaned := strings.TrimSpace(strings.ReplaceAll(nameOrPath, "\\", "/"))
	if cleaned == "" {
		return "", false
	}
	base := filepath.Base(cleaned)
	if idx := strings.IndexByte(base, ':'); idx >= 0 {
		base = base[:idx]
	}
	base = strings.TrimRight(base, ". ")
	ext := strings.ToLower(filepath.Ext(base))
	if ext == "" {
		return "", false
	}
	if _, blocked := blockedExecutableExts[ext]; blocked {
		return ext, true
	}
	return "", false
}
