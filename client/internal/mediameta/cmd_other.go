//go:build !windows

package mediameta

import "os/exec"

func configureSubprocess(_ *exec.Cmd) {}
