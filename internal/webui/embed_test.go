package webui_test

import (
	"io/fs"
	"testing"

	"github.com/selfstream-hub/enxame/internal/webui"
)

func TestDistFS(t *testing.T) {
	dist, err := webui.DistFS()
	if err != nil {
		t.Fatalf("DistFS: %v", err)
	}
	for _, f := range []string{"index.html", "icon.svg", "manifest.webmanifest"} {
		if _, err := fs.Stat(dist, f); err != nil {
			t.Fatalf("missing embedded asset %s: %v", f, err)
		}
	}
}
