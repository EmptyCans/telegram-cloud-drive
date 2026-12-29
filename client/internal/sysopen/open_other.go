//go:build !windows

package sysopen

import (
	"errors"
	"fmt"
	"os/exec"
	"runtime"
	"syscall"
)

func isProcessAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(pid, 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}

func ResolveDefaultMediaPlayer(_ string) (string, bool) {
	return "", false
}

func MarkFileFromInternet(_ string) {}

func OpenFileWithDefaultApp(filePath string) error {
	if ext, blocked := BlockedExecutableExtension(filePath); blocked {
		return fmt.Errorf("出于安全考虑，禁止直接运行可执行或脚本文件（%s），请下载到本地确认安全后再手动打开", ext)
	}
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", filePath)
	default:
		cmd = exec.Command("xdg-open", filePath)
	}
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("调用系统默认应用失败: %w", err)
	}
	go func() { _ = cmd.Wait() }()
	return nil
}
