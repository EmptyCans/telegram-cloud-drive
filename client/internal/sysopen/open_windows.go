//go:build windows

package sysopen

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"unsafe"
)

var (
	modShlwapi             = syscall.NewLazyDLL("shlwapi.dll")
	procAssocQueryStrW     = modShlwapi.NewProc("AssocQueryStringW")
	modShell32             = syscall.NewLazyDLL("shell32.dll")
	procShellExecuteW      = modShell32.NewProc("ShellExecuteW")
	modKernel32            = syscall.NewLazyDLL("kernel32.dll")
	procOpenProcess        = modKernel32.NewProc("OpenProcess")
	procGetExitCodeProcess = modKernel32.NewProc("GetExitCodeProcess")
)

const (
	assocFNone                     = 0x00000000
	assocStrExecutable             = 2
	swShowNormal                   = 1
	seErrNoAssoc                   = 31
	processQueryLimitedInformation = 0x1000
	stillActiveExitCode            = 259
	winErrAccessDenied             = syscall.Errno(5)
)

func isProcessAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	h, _, err := procOpenProcess.Call(
		uintptr(processQueryLimitedInformation),
		0,
		uintptr(uint32(pid)),
	)
	if h == 0 {
		// ERROR_ACCESS_DENIED indicates the PID exists under higher privileges.
		return errors.Is(err, winErrAccessDenied)
	}
	defer syscall.CloseHandle(syscall.Handle(h))

	var exitCode uint32
	r1, _, _ := procGetExitCodeProcess.Call(h, uintptr(unsafe.Pointer(&exitCode)))
	if r1 == 0 {
		return true
	}
	return exitCode == stillActiveExitCode
}

// ResolveDefaultMediaPlayer queries the Windows shell file association for ext
// (e.g. ".mp4") and returns a desktop executable path if it appears capable of
// playing HTTP stream URLs directly.
func ResolveDefaultMediaPlayer(ext string) (string, bool) {
	ext = strings.TrimSpace(ext)
	if ext == "" {
		return "", false
	}
	if !strings.HasPrefix(ext, ".") {
		ext = "." + ext
	}
	extPtr, err := syscall.UTF16PtrFromString(ext)
	if err != nil {
		return "", false
	}
	verbPtr, err := syscall.UTF16PtrFromString("open")
	if err != nil {
		return "", false
	}

	var size uint32
	// First call obtains required buffer length (including terminating NUL).
	r1, _, _ := procAssocQueryStrW.Call(
		uintptr(assocFNone),
		uintptr(assocStrExecutable),
		uintptr(unsafe.Pointer(extPtr)),
		uintptr(unsafe.Pointer(verbPtr)),
		0,
		uintptr(unsafe.Pointer(&size)),
	)
	// S_FALSE (1) or S_OK (0) with size > 1 indicates an association exists.
	if (r1 != 0 && r1 != 1) || size <= 1 || size > 4096 {
		return "", false
	}

	buf := make([]uint16, size)
	r1, _, _ = procAssocQueryStrW.Call(
		uintptr(assocFNone),
		uintptr(assocStrExecutable),
		uintptr(unsafe.Pointer(extPtr)),
		uintptr(unsafe.Pointer(verbPtr)),
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(unsafe.Pointer(&size)),
	)
	if r1 != 0 {
		return "", false
	}
	exePath := strings.TrimSpace(syscall.UTF16ToString(buf))
	if !IsStreamCapablePlayer(exePath) {
		return "", false
	}
	return exePath, true
}

const motwZoneIdentifier = "[ZoneTransfer]\r\nZoneId=3\r\n"

// MarkFileFromInternet writes the Windows Mark-of-the-Web (Zone.Identifier ADS)
// on NTFS volumes so Office, PDF readers, and archive handlers apply Protected View.
func MarkFileFromInternet(filePath string) {
	trimmed := strings.TrimSpace(filePath)
	if trimmed == "" {
		return
	}
	_ = os.WriteFile(trimmed+":Zone.Identifier", []byte(motwZoneIdentifier), 0o600)
}

// OpenFileWithDefaultApp opens a local file using the Windows default shell handler.
// If the extension has no registered handler, it falls back to the native "Open With" dialog.
func OpenFileWithDefaultApp(filePath string) error {
	if ext, blocked := BlockedExecutableExtension(filePath); blocked {
		return fmt.Errorf("出于安全考虑，禁止直接运行可执行或脚本文件（%s），请下载到本地确认安全后再手动打开", ext)
	}
	absPath, err := filepath.Abs(filePath)
	if err != nil {
		return err
	}
	verbPtr, err := syscall.UTF16PtrFromString("open")
	if err != nil {
		return err
	}
	filePtr, err := syscall.UTF16PtrFromString(absPath)
	if err != nil {
		return err
	}
	dirPtr, err := syscall.UTF16PtrFromString(filepath.Dir(absPath))
	if err != nil {
		return err
	}

	ret, _, callErr := procShellExecuteW.Call(
		0,
		uintptr(unsafe.Pointer(verbPtr)),
		uintptr(unsafe.Pointer(filePtr)),
		0,
		uintptr(unsafe.Pointer(dirPtr)),
		uintptr(swShowNormal),
	)
	if ret > 32 {
		return nil
	}
	if ret == seErrNoAssoc {
		cmd := exec.Command("rundll32.exe", "shell32.dll,OpenAs_RunDLL", absPath)
		if err := cmd.Start(); err != nil {
			return fmt.Errorf("打开系统「打开方式」对话框失败: %w", err)
		}
		go func() { _ = cmd.Wait() }()
		return nil
	}
	return fmt.Errorf("调用系统默认应用失败 (code=%d): %v", ret, callErr)
}
