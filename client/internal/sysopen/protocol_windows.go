//go:build windows

package sysopen

import (
	"fmt"
	"path/filepath"

	"golang.org/x/sys/windows/registry"
)

// RegisterURLProtocol registers a per-user custom URL protocol (e.g. tcd://)
// under HKEY_CURRENT_USER\Software\Classes\<scheme> without requiring elevation.
func RegisterURLProtocol(scheme, description, exePath string) error {
	if scheme == "" {
		scheme = ProtocolScheme
	}
	if description == "" {
		description = "URL:Telegram Cloud Drive Protocol"
	}
	absExe, err := filepath.Abs(exePath)
	if err != nil {
		return fmt.Errorf("resolve executable path: %w", err)
	}

	rootPath := `Software\Classes\` + scheme
	rootKey, _, err := registry.CreateKey(registry.CURRENT_USER, rootPath, registry.SET_VALUE)
	if err != nil {
		return fmt.Errorf("create protocol registry key: %w", err)
	}
	defer rootKey.Close()

	if err := rootKey.SetStringValue("", description); err != nil {
		return err
	}
	if err := rootKey.SetStringValue("URL Protocol", ""); err != nil {
		return err
	}

	iconKey, _, err := registry.CreateKey(registry.CURRENT_USER, rootPath+`\DefaultIcon`, registry.SET_VALUE)
	if err == nil {
		_ = iconKey.SetStringValue("", fmt.Sprintf(`"%s",0`, absExe))
		_ = iconKey.Close()
	}

	cmdKey, _, err := registry.CreateKey(registry.CURRENT_USER, rootPath+`\shell\open\command`, registry.SET_VALUE)
	if err != nil {
		return fmt.Errorf("create protocol command key: %w", err)
	}
	defer cmdKey.Close()

	cmdLine := fmt.Sprintf(`"%s" "%%1"`, absExe)
	if err := cmdKey.SetStringValue("", cmdLine); err != nil {
		return err
	}
	return nil
}
