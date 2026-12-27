//go:build !windows

package sysopen

func AllowSetForegroundWindow(_ int) {}

func BringWindowToFront(_ uintptr) {}
