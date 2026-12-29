//go:build !windows

package tg

func detectOSSystemProxy() string {
	return ""
}

func detectOSSystemProxyBypass() string {
	return ""
}
