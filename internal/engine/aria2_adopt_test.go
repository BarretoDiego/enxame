package engine_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/selfstream-hub/enxame/internal/domain"
	"github.com/selfstream-hub/enxame/internal/engine"
)

// fakeAria2Duplicate behaves like an aria2 daemon that outlived an enxame-node
// restart: the torrent is still registered, so adding it again fails with
// error 12, and tellActive lists the running download under the job's WorkDir.
func fakeAria2Duplicate(t *testing.T, activeDirs map[string]string, payload string) (*httptest.Server, *[]string) {
	t.Helper()
	var mu sync.Mutex
	var polled []string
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
		case "aria2.addUri", "aria2.addTorrent":
			_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": "enxame", "error": map[string]any{
				"code": 12, "message": "InfoHash 6f6d9121c59271d8eaba13a7210d7e4fc8ec4719 is already registered.",
			}})
		case "aria2.tellActive", "aria2.tellWaiting", "aria2.tellStopped":
			var list []map[string]any
			if req.Method == "aria2.tellActive" {
				for gid, dir := range activeDirs {
					list = append(list, map[string]any{"gid": gid, "dir": dir, "status": "active"})
				}
			}
			reply(list)
		case "aria2.tellStatus":
			var gid string
			_ = json.Unmarshal(req.Params[0], &gid)
			polled = append(polled, gid)
			reply(map[string]any{
				"status": "complete", "totalLength": "4", "completedLength": "4",
				"files": []map[string]string{{"path": payload, "selected": "true"}},
			})
		default:
			reply("OK")
		}
	}))
	t.Cleanup(srv.Close)
	return srv, &polled
}

func TestAria2AdoptsDownloadStillRegisteredAfterNodeRestart(t *testing.T) {
	work := t.TempDir()
	payload := filepath.Join(work, "album.flac")
	if err := os.WriteFile(payload, []byte("data"), 0o640); err != nil {
		t.Fatal(err)
	}
	other := filepath.Join(t.TempDir(), "job-other")
	srv, polled := fakeAria2Duplicate(t, map[string]string{"theirs": other, "ours": work}, payload)

	eng := engine.NewAria2Engine(srv.URL, "", srv.Client())
	eng.PollPeriod = 5 * time.Millisecond
	res, err := eng.Download(context.Background(), engine.DownloadRequest{
		SourceType: domain.SourceMagnet,
		SourceURI:  "magnet:?xt=urn:btih:6f6d9121c59271d8eaba13a7210d7e4fc8ec4719",
		WorkDir:    work,
	}, nil)
	if err != nil {
		t.Fatalf("download should adopt the registered GID, got: %v", err)
	}
	if res.PrimaryPath != payload {
		t.Fatalf("unexpected result: %+v", res)
	}
	if len(*polled) == 0 || (*polled)[0] != "ours" {
		t.Fatalf("expected to poll the GID under this job's WorkDir, polled %v", *polled)
	}
}

func TestAria2DuplicateFromAnotherJobStillFails(t *testing.T) {
	work := t.TempDir()
	srv, polled := fakeAria2Duplicate(t, map[string]string{"theirs": filepath.Join(t.TempDir(), "job-other")}, "")

	eng := engine.NewAria2Engine(srv.URL, "", srv.Client())
	eng.PollPeriod = 5 * time.Millisecond
	_, err := eng.Download(context.Background(), engine.DownloadRequest{
		SourceType: domain.SourceMagnet,
		SourceURI:  "magnet:?xt=urn:btih:6f6d9121c59271d8eaba13a7210d7e4fc8ec4719",
		WorkDir:    work,
	}, nil)
	if err == nil || !strings.Contains(err.Error(), "already registered") {
		t.Fatalf("expected the duplicate error to surface, got %v", err)
	}
	if len(*polled) != 0 {
		t.Fatalf("must not poll another job's download, polled %v", *polled)
	}
}
