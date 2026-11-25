package engine_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/selfstream-hub/enxame/internal/domain"
	"github.com/selfstream-hub/enxame/internal/engine"
)

// Simulates aria2 resolving a magnet: metadata GID completes and is followed by
// the real multi-file download, which first reports seeding-free completion.
func TestAria2MagnetFollowsMetadataAndReturnsAlbumRoot(t *testing.T) {
	work := t.TempDir()
	album := filepath.Join(work, "Some Album")
	for _, rel := range []string{"01.flac", "02.flac", "cover.jpg"} {
		if err := os.MkdirAll(album, 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(album, rel), []byte("data-"+rel), 0o640); err != nil {
			t.Fatal(err)
		}
	}

	var mu sync.Mutex
	var addOpts map[string]string
	realPolls := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Method string            `json:"method"`
			Params []json.RawMessage `json:"params"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		reply := func(result any) {
			_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": "enxame", "result": result})
		}
		mu.Lock()
		defer mu.Unlock()
		switch req.Method {
		case "aria2.addUri":
			_ = json.Unmarshal(req.Params[1], &addOpts)
			reply("meta")
		case "aria2.tellStatus":
			var gid string
			_ = json.Unmarshal(req.Params[0], &gid)
			if gid == "meta" {
				reply(map[string]any{
					"status": "complete", "totalLength": "4000", "completedLength": "4000",
					"followedBy": []string{"real"},
					"files":      []map[string]string{{"path": "[METADATA]abc", "selected": "true"}},
				})
				return
			}
			realPolls++
			status := "active"
			if realPolls > 1 {
				status = "complete"
			}
			reply(map[string]any{
				"status": status, "totalLength": "100", "completedLength": "100",
				"bittorrent": map[string]any{"info": map[string]string{"name": "Some Album"}},
				"files": []map[string]string{
					{"path": filepath.Join(album, "01.flac"), "selected": "true"},
					{"path": filepath.Join(album, "02.flac"), "selected": "true"},
					{"path": filepath.Join(album, "cover.jpg"), "selected": "true"},
				},
			})
		default:
			reply("OK")
		}
	}))
	defer srv.Close()

	eng := engine.NewAria2Engine(srv.URL, "", srv.Client())
	eng.PollPeriod = 5 * time.Millisecond
	res, err := eng.Download(context.Background(), engine.DownloadRequest{
		SourceType:   domain.SourceMagnet,
		SourceURI:    "magnet:?xt=urn:btih:0000000000000000000000000000000000000000",
		WorkDir:      work,
		MaxSeedRatio: 0,
	}, nil)
	if err != nil {
		t.Fatalf("download: %v", err)
	}
	if res.PrimaryPath != album || res.Name != "Some Album" || len(res.Files) != 3 {
		t.Fatalf("unexpected result: %+v", res)
	}
	want, _, _ := engine.HashPathSHA256(album)
	if res.SHA256 != want {
		t.Fatalf("sha mismatch %s vs %s", res.SHA256, want)
	}
	mu.Lock()
	defer mu.Unlock()
	if addOpts["seed-time"] != "0" {
		t.Fatalf("expected seed-time=0 when no seed ratio, got %v", addOpts)
	}
}
