package transfer_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/selfstream-hub/enxame/internal/domain"
	"github.com/selfstream-hub/enxame/internal/engine"
	"github.com/selfstream-hub/enxame/internal/transfer"
)

func writeAlbum(t *testing.T, root string) string {
	t.Helper()
	album := filepath.Join(root, "Album")
	files := map[string]string{
		"01 - Intro.flac":    "track-one",
		"02 - Song.flac":     "track-two-longer",
		"Scans/cover.jpg":    "jpeg-bytes",
		"Disc 2/01 - B.flac": "disc-two",
	}
	for rel, body := range files {
		p := filepath.Join(album, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o640); err != nil {
			t.Fatal(err)
		}
	}
	return album
}

func TestDeliverDirectoryToSuiteInboxKeepsEveryFile(t *testing.T) {
	tmp := t.TempDir()
	album := writeAlbum(t, filepath.Join(tmp, "work"))
	want, wantSize, err := engine.HashPathSHA256(album)
	if err != nil {
		t.Fatal(err)
	}
	suiteRoot := filepath.Join(tmp, "suite")

	res, err := transfer.Deliver(context.Background(), transfer.DeliverRequest{
		SourcePath:     album,
		Filename:       "Album",
		ExpectedSHA256: want,
		DestType:       domain.DestSuiteInbox,
		SuiteApp:       "vitrola",
		SuiteDataRoot:  suiteRoot,
	})
	if err != nil {
		t.Fatalf("deliver: %v", err)
	}
	wantPath := filepath.Join(suiteRoot, "discoteca", "inbox", "Album")
	if res.FinalPath != wantPath || res.SHA256 != want || res.Bytes != wantSize {
		t.Fatalf("unexpected result %+v (want path %s)", res, wantPath)
	}
	files, err := engine.ListTreeFiles(wantPath)
	if err != nil || len(files) != 4 {
		t.Fatalf("expected 4 delivered files, got %v err=%v", files, err)
	}
	if _, err := os.Stat(album); !os.IsNotExist(err) {
		t.Fatalf("source tree should be gone after move, stat err=%v", err)
	}

	// A second album with the same name must not merge into the first one.
	album2 := writeAlbum(t, filepath.Join(tmp, "work2"))
	res2, err := transfer.Deliver(context.Background(), transfer.DeliverRequest{
		SourcePath:    album2,
		Filename:      "Album",
		DestType:      domain.DestSuiteInbox,
		SuiteApp:      "vitrola",
		SuiteDataRoot: suiteRoot,
	})
	if err != nil {
		t.Fatalf("second deliver: %v", err)
	}
	if res2.FinalPath != wantPath+" (2)" {
		t.Fatalf("expected suffixed path, got %s", res2.FinalPath)
	}
}

func TestDeliverDirectoryRejectsChangedTree(t *testing.T) {
	tmp := t.TempDir()
	album := writeAlbum(t, tmp)
	_, err := transfer.Deliver(context.Background(), transfer.DeliverRequest{
		SourcePath:     album,
		ExpectedSHA256: "00",
		DestType:       domain.DestLocal,
		LocalRoot:      filepath.Join(tmp, "out"),
	})
	if err == nil {
		t.Fatal("expected hash mismatch for tampered tree")
	}
}

func TestDeliverDirectoryToNodePushesEachFile(t *testing.T) {
	tmp := t.TempDir()
	album := writeAlbum(t, filepath.Join(tmp, "work"))
	recvRoot := filepath.Join(tmp, "remote-suite")

	receiver := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer peer" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		res, err := transfer.ReceiveStream(r.Body, transfer.ReceiveConfig{
			SuiteDataRoot: recvRoot,
			DestType:      domain.DestinationType(r.Header.Get("X-Enxame-Dest-Type")),
			DestSubpath:   r.Header.Get("X-Enxame-Dest-Subpath"),
			SuiteApp:      r.Header.Get("X-Enxame-Suite-App"),
			Filename:      r.Header.Get("X-Enxame-Filename"),
			ExpectedHash:  r.Header.Get("X-Content-SHA256"),
		})
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"finalPath":"` + res.FinalPath + `","sha256":"` + res.SHA256 + `","bytes":1}`))
	}))
	defer receiver.Close()

	res, err := transfer.Deliver(context.Background(), transfer.DeliverRequest{
		SourcePath:      album,
		Filename:        "Album",
		DestType:        domain.DestSuiteInbox,
		SuiteApp:        "vitrola",
		TargetNodeURL:   receiver.URL,
		TargetNodeToken: "peer",
		HTTPClient:      receiver.Client(),
	})
	if err != nil {
		t.Fatalf("deliver to node: %v", err)
	}
	wantRoot := filepath.Join(recvRoot, "discoteca", "inbox", "Album")
	if filepath.Clean(res.FinalPath) != wantRoot {
		t.Fatalf("final path %s, want %s", res.FinalPath, wantRoot)
	}
	for _, rel := range []string{"01 - Intro.flac", "Disc 2/01 - B.flac", "Scans/cover.jpg"} {
		if _, err := os.Stat(filepath.Join(wantRoot, filepath.FromSlash(rel))); err != nil {
			t.Fatalf("missing %s on receiver: %v", rel, err)
		}
	}
}
