package engine_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/selfstream-hub/enxame/internal/domain"
	"github.com/selfstream-hub/enxame/internal/engine"
)

func TestTokenBucketCleanupAndSanitize(t *testing.T) {
	// Rate-limited wait must respect context cancellation.
	tb := engine.NewTokenBucket(1024) // 1 KiB/s
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	if err := tb.Wait(ctx, 1<<20); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected deadline exceeded while throttled, got %v", err)
	}

	// Unlimited bucket never blocks.
	unlimited := engine.NewTokenBucket(0)
	if err := unlimited.Wait(context.Background(), 1<<20); err != nil {
		t.Fatalf("unlimited bucket must not block: %v", err)
	}
	// Nil bucket and zero-length requests are no-ops.
	var nilBucket *engine.TokenBucket
	if err := nilBucket.Wait(context.Background(), 10); err != nil {
		t.Fatalf("nil bucket must not block: %v", err)
	}
	if err := tb.Wait(context.Background(), 0); err != nil {
		t.Fatalf("zero-byte wait must not block: %v", err)
	}

	// Dynamic reconfiguration: raising the rate unblocks quickly.
	slow := engine.NewTokenBucket(1)
	done := make(chan error, 1)
	go func() { done <- slow.Wait(context.Background(), 64*1024) }()
	time.Sleep(10 * time.Millisecond)
	slow.SetRate(50 * 1024 * 1024)
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("wait after rate bump: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("rate bump did not unblock the limiter")
	}

	// CleanupTempFiles: missing dir is a no-op; stale .part/.enxame.tmp removed, others kept.
	if n, err := engine.CleanupTempFiles(filepath.Join(t.TempDir(), "missing"), time.Hour, time.Now()); n != 0 || err != nil {
		t.Fatalf("missing dir cleanup: n=%d err=%v", n, err)
	}
	if n, err := engine.CleanupTempFiles("", time.Hour, time.Now()); n != 0 || err != nil {
		t.Fatalf("empty dir cleanup: n=%d err=%v", n, err)
	}
	workDir := t.TempDir()
	old := time.Now().Add(-48 * time.Hour)
	for name, age := range map[string]time.Time{
		"stale.part":       old,
		"stale.enxame.tmp": old,
		"keep.bin":         old,
		"fresh.part":       time.Now(),
	} {
		p := filepath.Join(workDir, name)
		if err := os.WriteFile(p, []byte("x"), 0o640); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
		if err := os.Chtimes(p, age, age); err != nil {
			t.Fatalf("chtimes %s: %v", name, err)
		}
	}
	removed, err := engine.CleanupTempFiles(workDir, 24*time.Hour, time.Now())
	if err != nil || removed != 2 {
		t.Fatalf("expected 2 removed temp files, got %d err=%v", removed, err)
	}
	for _, kept := range []string{"keep.bin", "fresh.part"} {
		if _, err := os.Stat(filepath.Join(workDir, kept)); err != nil {
			t.Fatalf("%s must be preserved: %v", kept, err)
		}
	}

	// SanitizeFilename must never escape the directory.
	for in, want := range map[string]string{
		"":  "download.bin",
		".": "download.bin",
		// ".." must never survive (traversal) nor collapse to an ambiguous "_";
		// the safe fallback name is used instead.
		"..":                "download.bin",
		"...":               "_.",
		"a..b":              "a_b",
		"../../etc/passwd":  "passwd",
		"a/b/c.bin":         "c.bin",
		"  spaced name.mp4": "spaced name.mp4",
	} {
		if got := engine.SanitizeFilename(in); got != want {
			t.Fatalf("SanitizeFilename(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestHTTPDownloaderReportsFailureToResetPartialFile(t *testing.T) {
	work := t.TempDir()
	partPath := filepath.Join(work, "file.bin.part")
	if err := os.WriteFile(partPath, []byte("partial"), 0o640); err != nil {
		t.Fatal(err)
	}

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Range") == "" {
			t.Error("unexpected retry after failure to remove the partial file")
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		if err := os.Remove(partPath); err != nil {
			t.Error(err)
		}
		if err := os.Mkdir(partPath, 0o750); err != nil {
			t.Error(err)
		}
		if err := os.WriteFile(filepath.Join(partPath, "keep"), nil, 0o640); err != nil {
			t.Error(err)
		}
		w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
	}))
	defer server.Close()

	_, err := engine.NewHTTPDownloader(server.Client()).Download(context.Background(), engine.DownloadRequest{
		JobID: "reset-failure", SourceURI: server.URL + "/file.bin", Name: "file.bin", WorkDir: work,
	}, nil)
	if err == nil || !strings.Contains(err.Error(), "reset partial download") {
		t.Fatalf("expected a partial-file reset error, got %v", err)
	}
}

func TestHTTPDownloaderAndNativeEngineErrorPaths(t *testing.T) {
	hdl := engine.NewHTTPDownloader(nil)

	// Invalid URL schemes are rejected before any network call.
	if _, err := hdl.Download(context.Background(), engine.DownloadRequest{SourceURI: "ftp://x/y"}, nil); err == nil {
		t.Fatal("expected invalid scheme error")
	}
	// HTTP error statuses surface.
	notFound := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	}))
	defer notFound.Close()
	if _, err := hdl.Download(context.Background(), engine.DownloadRequest{SourceURI: notFound.URL + "/f.bin"}, nil); err == nil {
		t.Fatal("expected HTTP 404 error")
	}

	// A stale .part file with a 416 response must trigger a clean restart from byte 0.
	payload := []byte("restart-from-zero-payload")
	restartSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.Header.Get("Range"), "bytes=") {
			w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
			return
		}
		http.ServeContent(w, r, "file.bin", time.Now(), strings.NewReader(string(payload)))
	}))
	defer restartSrv.Close()
	work := t.TempDir()
	if err := os.WriteFile(filepath.Join(work, "file.bin.part"), []byte("garbage-prefix"), 0o640); err != nil {
		t.Fatalf("seed part file: %v", err)
	}
	res, err := hdl.Download(context.Background(), engine.DownloadRequest{
		JobID: "restart", SourceURI: restartSrv.URL + "/file.bin", Name: "file.bin", WorkDir: work,
	}, nil)
	if err != nil {
		t.Fatalf("restart download: %v", err)
	}
	got, _ := os.ReadFile(res.PrimaryPath)
	if string(got) != string(payload) {
		t.Fatalf("restart payload mismatch: %q", string(got))
	}

	// Cancelling mid-download returns context.Canceled and leaves the .part file for resume.
	slowSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", "1048576")
		w.WriteHeader(http.StatusOK)
		for i := 0; i < 64; i++ {
			if _, err := w.Write(make([]byte, 16384)); err != nil {
				return
			}
			w.(http.Flusher).Flush()
			time.Sleep(5 * time.Millisecond)
		}
	}))
	defer slowSrv.Close()
	cancelCtx, cancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(15 * time.Millisecond)
		cancel()
	}()
	_, err = hdl.Download(cancelCtx, engine.DownloadRequest{
		JobID: "cancel", SourceURI: slowSrv.URL + "/slow.bin", WorkDir: t.TempDir(), MaxDownBps: 1024,
	}, nil)
	if err == nil {
		t.Fatal("expected cancellation error")
	}

	// NativeEngine rejects unknown source types and unavailable yt-dlp.
	native := engine.NewNativeEngine()
	if _, err := native.Download(context.Background(), engine.DownloadRequest{SourceType: "carrier-pigeon"}, nil); err == nil {
		t.Fatal("expected unsupported source type error")
	}
	native.YTDLP = engine.NewYTDLPDownloader(filepath.Join(t.TempDir(), "no-such-ytdlp"))
	if _, err := native.Download(context.Background(), engine.DownloadRequest{
		SourceType: domain.SourceYTDLP, SourceURI: "https://example.invalid/v",
	}, nil); err == nil {
		t.Fatal("expected missing yt-dlp error")
	}

	// Magnet without webseed and without .torrent must fail with a clear message.
	if _, err := native.Download(context.Background(), engine.DownloadRequest{
		SourceType: domain.SourceMagnet,
		SourceURI:  "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567",
		WorkDir:    t.TempDir(),
	}, nil); err == nil {
		t.Fatal("expected unresolvable magnet error")
	}
}

func TestTorrentTrackerAndBencodeErrors(t *testing.T) {
	// Invalid magnet URIs.
	for _, bad := range []string{"http://x/y", "magnet:?dn=nohash", "magnet:?xt=urn:btih:zzzz"} {
		if _, err := engine.ParseMagnet(bad); err == nil {
			t.Fatalf("expected magnet parse error for %q", bad)
		}
	}
	// Base32 infohash is accepted.
	if _, err := engine.ParseMagnet("magnet:?xt=urn:btih:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"); err != nil {
		t.Fatalf("expected base32 magnet to parse: %v", err)
	}

	// Invalid/empty .torrent payloads.
	for _, raw := range [][]byte{nil, []byte("not-bencode"), []byte("d3:abc")} {
		if _, err := engine.ParseTorrent(raw); err == nil {
			t.Fatalf("expected torrent parse error for %q", raw)
		}
	}

	// Tracker: non-HTTP scheme and failing HTTP status are rejected.
	if _, _, err := engine.AnnounceHTTP(context.Background(), nil, "udp://tracker:1337", engine.AnnounceParams{}); err == nil {
		t.Fatal("expected unsupported tracker scheme error")
	}
	failing := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer failing.Close()
	if _, _, err := engine.AnnounceHTTP(context.Background(), failing.Client(), failing.URL, engine.AnnounceParams{}); err == nil {
		t.Fatal("expected tracker HTTP error")
	}
	// Tracker "failure reason" is surfaced.
	reasonSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		body, _ := engine.BencodeEncode(map[string]any{"failure reason": "torrent not registered"})
		_, _ = w.Write(body)
	}))
	defer reasonSrv.Close()
	if _, _, err := engine.AnnounceHTTP(context.Background(), reasonSrv.Client(), reasonSrv.URL, engine.AnnounceParams{}); err == nil || !strings.Contains(err.Error(), "not registered") {
		t.Fatalf("expected tracker failure reason, got %v", err)
	}

	// LocalTracker rejects malformed info_hash and removes peers on "stopped".
	tracker := engine.NewLocalTracker()
	rec := httptest.NewRecorder()
	tracker.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/announce?info_hash=short", nil))
	dec, err := engine.BencodeDecode(rec.Body.Bytes())
	if err != nil {
		t.Fatalf("decode tracker failure: %v", err)
	}
	if d, ok := dec.(map[string]any); !ok || d["failure reason"] == nil {
		t.Fatalf("expected failure reason for malformed info_hash, got %v", dec)
	}
	// Dictionary-style (non-compact) peer list parsing.
	dictPeers := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		body, _ := engine.BencodeEncode(map[string]any{
			"interval": int64(60),
			"peers": []any{
				map[string]any{"ip": "127.0.0.1", "port": int64(6881)},
				map[string]any{"ip": "not-an-ip", "port": int64(1)},
			},
		})
		_, _ = w.Write(body)
	}))
	defer dictPeers.Close()
	peers, interval, err := engine.AnnounceHTTP(context.Background(), dictPeers.Client(), dictPeers.URL, engine.AnnounceParams{})
	if err != nil || len(peers) != 1 || interval != 60 || peers[0].String() != "127.0.0.1:6881" {
		t.Fatalf("dictionary peer parsing failed: %+v interval=%d err=%v", peers, interval, err)
	}
}

func TestAria2RPCErrorBranches(t *testing.T) {
	newRPC := func(t *testing.T, resp map[string]any, status int) (*engine.Aria2Engine, *httptest.Server) {
		t.Helper()
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(status)
			_ = json.NewEncoder(w).Encode(resp)
		}))
		t.Cleanup(srv.Close)
		return engine.NewAria2Engine(srv.URL, "secret", srv.Client()), srv
	}

	// JSON-RPC error object.
	rpcErr, _ := newRPC(t, map[string]any{
		"jsonrpc": "2.0", "id": "enxame",
		"error": map[string]any{"code": 1, "message": "unauthorized"},
	}, http.StatusOK)
	if _, err := engine.NewAria2Engine(rpcErr.RPCURL, "", nil).Download(context.Background(), engine.DownloadRequest{
		SourceType: domain.SourceHTTP, SourceURI: "http://127.0.0.1:1/x",
	}, nil); err == nil {
		t.Fatal("expected aria2 RPC error")
	}

	// HTTP failure.
	_, httpSrv := newRPC(t, map[string]any{}, http.StatusInternalServerError)
	if _, err := engine.NewAria2Engine(httpSrv.URL, "", httpSrv.Client()).Download(context.Background(), engine.DownloadRequest{
		SourceType: domain.SourceHTTP, SourceURI: "http://127.0.0.1:1/x",
	}, nil); err == nil {
		t.Fatal("expected aria2 HTTP error")
	}

	// Empty GID.
	emptyGID, _ := newRPC(t, map[string]any{"jsonrpc": "2.0", "id": "enxame", "result": ""}, http.StatusOK)
	if _, err := engine.NewAria2Engine(emptyGID.RPCURL, "", nil).Download(context.Background(), engine.DownloadRequest{
		SourceType: domain.SourceHTTP, SourceURI: "http://127.0.0.1:1/x",
	}, nil); err == nil {
		t.Fatal("expected empty GID error")
	}

	// Status "error" and "removed".
	for status, wantCanceled := range map[string]bool{"error": false, "removed": true} {
		st := status
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var req struct {
				Method string `json:"method"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			if req.Method == "aria2.tellStatus" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"jsonrpc": "2.0", "id": "enxame",
					"result": map[string]any{"status": st, "errorMessage": "boom"},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": "enxame", "result": "gid"})
		}))
		eng := engine.NewAria2Engine(srv.URL, "", srv.Client())
		eng.PollPeriod = 5 * time.Millisecond
		_, err := eng.Download(context.Background(), engine.DownloadRequest{
			SourceType: domain.SourceHTTP, SourceURI: "http://127.0.0.1:1/x",
		}, nil)
		if err == nil {
			srv.Close()
			t.Fatalf("expected error for aria2 status %q", st)
		}
		if wantCanceled != errors.Is(err, context.Canceled) {
			srv.Close()
			t.Fatalf("aria2 status %q: unexpected error kind %v", st, err)
		}
		srv.Close()
	}
}
