//go:build embed_public

package webui

import (
	"embed"
	"io/fs"
)

//go:embed all:embedded_public
var embeddedPublicRaw embed.FS

func embeddedPublicFS() fs.FS {
	sub, err := fs.Sub(embeddedPublicRaw, "embedded_public")
	if err != nil {
		return nil
	}
	return sub
}
