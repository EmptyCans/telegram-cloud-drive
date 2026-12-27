//go:build !embed_public

package webui

import "io/fs"

func embeddedPublicFS() fs.FS {
	return nil
}
