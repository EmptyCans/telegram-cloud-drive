//go:build windows

package sysopen

import (
	"syscall"
)

var (
	user32DLL                    = syscall.NewLazyDLL("user32.dll")
	procAllowSetForegroundWindow = user32DLL.NewProc("AllowSetForegroundWindow")
	procIsIconic                 = user32DLL.NewProc("IsIconic")
	procShowWindow               = user32DLL.NewProc("ShowWindow")
	procSetForegroundWindow      = user32DLL.NewProc("SetForegroundWindow")
	procBringWindowToTop         = user32DLL.NewProc("BringWindowToTop")
	procSetWindowPos             = user32DLL.NewProc("SetWindowPos")
)

const (
	swShow        = 5
	swRestore     = 9
	swpNoSize     = 0x0001
	swpNoMove     = 0x0002
	swpShowWindow = 0x0040
)

var (
	hwndTopMost   = ^uintptr(0) // (HWND)-1
	hwndNoTopMost = ^uintptr(1) // (HWND)-2
)

// AllowSetForegroundWindow grants the target PID permission to bring its
// window to the foreground (official Win32 mechanism for single-instance handoff).
func AllowSetForegroundWindow(pid int) {
	if pid <= 0 {
		return
	}
	_, _, _ = procAllowSetForegroundWindow.Call(uintptr(uint32(pid)))
}

// BringWindowToFront restores a minimized/hidden window and brings it cleanly
// above other windows such as the browser that triggered a tcd:// deep link.
func BringWindowToFront(hwnd uintptr) {
	if hwnd == 0 {
		return
	}
	if iconic, _, _ := procIsIconic.Call(hwnd); iconic != 0 {
		_, _, _ = procShowWindow.Call(hwnd, swRestore)
	} else {
		_, _, _ = procShowWindow.Call(hwnd, swShow)
	}
	_, _, _ = procBringWindowToTop.Call(hwnd)
	ok, _, _ := procSetForegroundWindow.Call(hwnd)
	if ok == 0 {
		// Gentle Z-order nudge if Windows foreground lock prevented immediate activation.
		_, _, _ = procSetWindowPos.Call(hwnd, hwndTopMost, 0, 0, 0, 0, swpNoMove|swpNoSize|swpShowWindow)
		_, _, _ = procSetWindowPos.Call(hwnd, hwndNoTopMost, 0, 0, 0, 0, swpNoMove|swpNoSize|swpShowWindow)
		_, _, _ = procSetForegroundWindow.Call(hwnd)
	}
}
