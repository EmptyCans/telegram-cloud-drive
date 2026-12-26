//go:build !windows

package tg

func detectOSSystemProxy() string {
	return ""
}
