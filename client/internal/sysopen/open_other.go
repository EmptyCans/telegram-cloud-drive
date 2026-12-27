//go:build !windows

package sysopen

import (
	"fmt"
	"os/exec"
	"runtime"
)

func ResolveDefaultMediaPlayer(_ string) (string, bool) {
	return "", false
}

func OpenFileWithDefaultApp(filePath string) error {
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
