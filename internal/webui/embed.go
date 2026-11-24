package webui

import (
	"embed"
	"io/fs"
)

//go:embed all:dist
var embedded embed.FS

// DistFS returns the embedded React/Vite PWA build assets.
func DistFS() (fs.FS, error) {
	return fs.Sub(embedded, "dist")
}
