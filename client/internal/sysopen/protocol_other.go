//go:build !windows

package sysopen

func RegisterURLProtocol(_, _, _ string) error {
	return nil
}
