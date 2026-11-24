package engine_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/selfstream-hub/enxame/internal/domain"
	"github.com/selfstream-hub/enxame/internal/engine"
)

func TestBencodeAndMagnetAndTorrentMeta(t *testing.T) {
	sample := map[string]any{
		"announce":      "http://127.0.0.1:9999/announce",
		"announce-list": []any{[]any{"http://127.0.0.1:9999/announce"}, []any{"http://127.0.0.1:9998/announce"}},
		"url-list":      []string{"http://127.0.0.1/file"},
		"info": map[string]any{
			"length":       int64(42),
			"name":         "hello.txt",
			"piece length": int64(16384),
			"pieces":       string(make([]byte, 20)),
		},
	}
	enc, err := engine.BencodeEncode(sample)
	if err != nil {
		t.Fatalf("bencode encode: %v", err)
	}
	dec, err := engine.BencodeDecode(enc)
	if err != nil {
		t.Fatalf("bencode decode: %v", err)
	}
	if _, ok := dec.(map[string]any); !ok {
		t.Fatalf("expected dict, got %T", dec)
	}
	rawInfo, err := engine.BencodeExtractDictKeyRaw(enc, "info")
	if err != nil || len(rawInfo) == 0 {
		t.Fatalf("extract raw info failed: %v", err)
	}
	meta, err := engine.ParseTorrent(enc)
	if err != nil || len(meta.Trackers) != 2 || len(meta.WebSeeds) != 1 {
		t.Fatalf("parse torrent failed: %+v err=%v", meta, err)
	}

	// Multi-file torrent parsing
	pHash := sha1.Sum([]byte("abcd"))
	multiRaw, err := engine.BencodeEncode(map[string]any{
		"info": map[string]any{
			"name":         "album",
			"piece length": int64(16384),
			"pieces":       string(pHash[:]),
			"files": []any{
				map[string]any{"length": int64(2), "path": []any{"disc1", "01.flac"}},
				map[string]any{"length": int64(2), "path": []any{"disc1", "02.flac"}},
			},
		},
	})
	if err != nil {
		t.Fatalf("encode multifile: %v", err)
	}
	multiMeta, err := engine.ParseTorrent(multiRaw)
	if err != nil || !multiMeta.IsMultiFile || len(multiMeta.Files) != 2 || multiMeta.TotalLength != 4 {
		t.Fatalf("parse multifile failed: %+v err=%v", multiMeta, err)
	}

	// Invalid bencode inputs
	for _, bad := range []string{"", "i42", "iabce", "l1:a", "d1:a", "99:short", "x123", "i1eextra"} {
		if _, err := engine.BencodeDecode([]byte(bad)); err == nil {
			t.Fatalf("expected decode error for %q", bad)
		}
	}

	// Magnet hex & base32
	magHex, err := engine.ParseMagnet("magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=test.iso&tr=http://127.0.0.1/announce&ws=http://127.0.0.1/test.iso")
	if err != nil || magHex.DisplayName != "test.iso" || len(magHex.Trackers) != 1 || len(magHex.WebSeeds) != 1 {
		t.Fatalf("magnet hex parse failed: %+v err=%v", magHex, err)
	}
	magB32, err := engine.ParseMagnet("magnet:?xt=urn:btih:AEBAGBAFAYDQQCIKBMGA2DQPCAIREEYU")
	if err != nil || len(magB32.InfoHashHex) != 40 {
		t.Fatalf("magnet base32 parse failed: %+v err=%v", magB32, err)
	}
	if _, err := engine.ParseMagnet("http://not-a-magnet"); err == nil {
		t.Fatal("expected error for non-magnet")
	}
	if _, err := engine.ParseMagnet("magnet:?dn=no-hash"); err == nil {
		t.Fatal("expected error for magnet without btih")
	}
}

func TestHTTPDownloaderResumeAndCleanup(t *testing.T) {
	payload := make([]byte, 128*1024)
	_, _ = rand.Read(payload)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/missing" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Disposition", `attachment; filename="sample.bin"`)
		http.ServeContent(w, r, "sample.bin", time.Now(), bytes.NewReader(payload))
	}))
	defer srv.Close()

	workDir := t.TempDir()
	// Pre-write first 32 KiB to .part to exercise HTTP 206 Range resume!
	partPath := filepath.Join(workDir, "sample.bin.part")
	if err := os.WriteFile(partPath, payload[:32*1024], 0o640); err != nil {
		t.Fatalf("seed part: %v", err)
	}

	dl := engine.NewHTTPDownloader(srv.Client())
	var sawProgress bool
	res, err := dl.Download(context.Background(), engine.DownloadRequest{
		JobID:      "http-1",
		SourceType: domain.SourceHTTP,
		SourceURI:  srv.URL + "/sample.bin",
		Name:       "sample.bin",
		WorkDir:    workDir,
		MaxDownBps: 2 * 1024 * 1024,
	}, func(p engine.ProgressSnapshot) {
		sawProgress = true
	})
	if err != nil {
		t.Fatalf("http download failed: %v", err)
	}
	if !sawProgress || res.TotalBytes != int64(len(payload)) {
		t.Fatalf("unexpected download result: %+v", res)
	}
	got, err := os.ReadFile(res.PrimaryPath)
	if err != nil || !bytes.Equal(got, payload) {
		t.Fatalf("resumed file content mismatch")
	}

	// 404 & invalid URL errors
	if _, err := dl.Download(context.Background(), engine.DownloadRequest{
		JobID: "http-404", SourceType: domain.SourceHTTP, SourceURI: srv.URL + "/missing", WorkDir: workDir,
	}, nil); err == nil {
		t.Fatal("expected error for HTTP 404")
	}
	if _, err := dl.Download(context.Background(), engine.DownloadRequest{
		JobID: "http-bad", SourceType: domain.SourceHTTP, SourceURI: "ftp://unsupported", WorkDir: workDir,
	}, nil); err == nil {
		t.Fatal("expected error for non-HTTP scheme")
	}

	// TokenBucket SetRate + Wait
	tb := engine.NewTokenBucket(1024 * 1024)
	tb.SetRate(512 * 1024)
	if err := tb.Wait(context.Background(), 1024); err != nil {
		t.Fatalf("token bucket wait: %v", err)
	}
	tb.SetRate(0)
	if err := tb.Wait(context.Background(), 1024); err != nil {
		t.Fatalf("unlimited token bucket wait: %v", err)
	}

	// Test CleanupTempFiles removes stale .part/.enxame.tmp only
	stale := filepath.Join(workDir, "old.part")
	fresh := filepath.Join(workDir, "new.part")
	_ = os.WriteFile(stale, []byte("x"), 0o640)
	_ = os.WriteFile(fresh, []byte("y"), 0o640)
	oldTime := time.Now().Add(-48 * time.Hour)
	_ = os.Chtimes(stale, oldTime, oldTime)
	removed, err := engine.CleanupTempFiles(workDir, 24*time.Hour, time.Now())
	if err != nil || removed != 1 {
		t.Fatalf("expected 1 stale temp removed, got %d err=%v", removed, err)
	}
}

func TestNativeTorrentTrackerPeerWebSeedMagnetAndYTDLP(t *testing.T) {
	payload := make([]byte, 96*1024)
	_, _ = rand.Read(payload)

	seedDir := t.TempDir()
	srcFile := filepath.Join(seedDir, "archive.tar")
	if err := os.WriteFile(srcFile, payload, 0o640); err != nil {
		t.Fatalf("write seed file: %v", err)
	}

	tracker := engine.NewLocalTracker()
	trackerSrv := httptest.NewServer(tracker)
	defer trackerSrv.Close()

	torrentBytes, meta, err := engine.BuildSingleFileTorrent(srcFile, 16*1024, []string{trackerSrv.URL + "/announce"}, nil)
	if err != nil {
		t.Fatalf("build torrent: %v", err)
	}

	webSeedSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/archive.torrent" {
			_, _ = w.Write(torrentBytes)
			return
		}
		http.ServeContent(w, r, "archive.tar", time.Now(), bytes.NewReader(payload))
	}))
	defer webSeedSrv.Close()

	seeder, err := engine.StartPeerSeeder("127.0.0.1:0", meta, payload, 0)
	if err != nil {
		t.Fatalf("start peer seeder: %v", err)
	}
	defer seeder.Close()

	if _, _, err := engine.AnnounceHTTP(context.Background(), trackerSrv.Client(), trackerSrv.URL+"/announce", engine.AnnounceParams{
		InfoHash: meta.InfoHash,
		PeerID:   seeder.PeerID(),
		Port:     seeder.Addr().Port,
		Left:     0,
		Event:    "started",
	}); err != nil {
		t.Fatalf("seeder announce: %v", err)
	}

	eng := engine.NewNativeEngine()
	eng.SeedWait = 150 * time.Millisecond
	if eng.Name() != "native" || len(eng.Capabilities()) == 0 {
		t.Fatalf("unexpected native metadata")
	}

	// 1. Download via BEP 3 peer + short seeding window (MaxSeedRatio > 0)
	var sawSeeding bool
	res, err := eng.Download(context.Background(), engine.DownloadRequest{
		JobID:        "bt-peer-1",
		SourceType:   domain.SourceTorrent,
		TorrentBytes: torrentBytes,
		WorkDir:      t.TempDir(),
		MaxSeedRatio: 1.0,
	}, func(p engine.ProgressSnapshot) {
		if p.State == domain.JobSeeding {
			sawSeeding = true
		}
	})
	if err != nil {
		t.Fatalf("native torrent download via peer failed: %v", err)
	}
	if !sawSeeding {
		t.Fatal("expected seeding state when MaxSeedRatio > 0")
	}
	got, err := os.ReadFile(res.PrimaryPath)
	if err != nil || !bytes.Equal(got, payload) {
		t.Fatal("torrent peer download content mismatch")
	}

	// 2. Download via remote .torrent URL
	resURL, err := eng.Download(context.Background(), engine.DownloadRequest{
		JobID:        "bt-url-1",
		SourceType:   domain.SourceTorrent,
		SourceURI:    webSeedSrv.URL + "/archive.torrent",
		WorkDir:      t.TempDir(),
		MaxSeedRatio: 0,
	}, nil)
	if err != nil || resURL.SHA256 != res.SHA256 {
		t.Fatalf("remote .torrent URL failed: %+v err=%v", resURL, err)
	}

	// 3. Download via BEP 19 WebSeed fallback
	wsTorrent, _, err := engine.BuildSingleFileTorrent(srcFile, 16*1024, nil, []string{webSeedSrv.URL + "/archive.tar"})
	if err != nil {
		t.Fatalf("build webseed torrent: %v", err)
	}
	res2, err := eng.Download(context.Background(), engine.DownloadRequest{
		JobID:        "bt-webseed-1",
		SourceType:   domain.SourceTorrent,
		TorrentBytes: wsTorrent,
		WorkDir:      t.TempDir(),
	}, nil)
	if err != nil || res2.SHA256 != res.SHA256 {
		t.Fatalf("webseed download failed: %+v err=%v", res2, err)
	}

	// 4. Download via Magnet URI with WebSeed (ws=)
	magURI := "magnet:?xt=urn:btih:" + meta.InfoHashHex + "&dn=archive.tar&ws=" + webSeedSrv.URL + "/archive.tar"
	resMag, err := eng.Download(context.Background(), engine.DownloadRequest{
		JobID:      "bt-mag-1",
		SourceType: domain.SourceMagnet,
		SourceURI:  magURI,
		WorkDir:    t.TempDir(),
	}, nil)
	if err != nil || resMag.SHA256 != res.SHA256 {
		t.Fatalf("magnet webseed download failed: %+v err=%v", resMag, err)
	}

	// 5. Optional yt-dlp adapter tested with a mock executable script
	fakeDir := t.TempDir()
	fakeYTDLP := filepath.Join(fakeDir, "yt-dlp")
	script := "#!/bin/sh\nout=\"\"\nwhile [ $# -gt 0 ]; do\n  if [ \"$1\" = \"-o\" ]; then out=\"$2\"; shift 2; continue; fi\n  shift\ndone\necho '[download]  50.0% of 10KiB'\nprintf 'video-bytes' > \"$out\"\necho \"$out\"\n"
	_ = os.WriteFile(fakeYTDLP, []byte(script), 0o755)
	eng.YTDLP = engine.NewYTDLPDownloader(fakeYTDLP)
	var sawYTDLPProg bool
	resYT, err := eng.Download(context.Background(), engine.DownloadRequest{
		JobID:      "yt-1",
		SourceType: domain.SourceYTDLP,
		SourceURI:  "https://example.invalid/watch?v=123",
		Name:       "clip.mp4",
		WorkDir:    t.TempDir(),
		MaxDownBps: 1024 * 1024,
	}, func(p engine.ProgressSnapshot) {
		if p.Progress >= 0.5 {
			sawYTDLPProg = true
		}
	})
	if err != nil || !sawYTDLPProg || resYT.TotalBytes != 11 {
		t.Fatalf("yt-dlp adapter failed: %+v prog=%v err=%v", resYT, sawYTDLPProg, err)
	}
}

func TestAria2EngineJSONRPC(t *testing.T) {
	workDir := t.TempDir()
	outFile := filepath.Join(workDir, "aria.bin")
	_ = os.WriteFile(outFile, []byte("aria2-verified-content"), 0o640)

	polls := 0
	mockRPC := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Method string `json:"method"`
			Params []any  `json:"params"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		switch req.Method {
		case "aria2.addUri", "aria2.addTorrent":
			_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": "enxame", "result": "gid-123"})
		case "aria2.tellStatus":
			polls++
			status := "active"
			if polls >= 2 {
				status = "complete"
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      "enxame",
				"result": map[string]any{
					"status":          status,
					"totalLength":     "22",
					"completedLength": "22",
					"uploadLength":    "0",
					"downloadSpeed":   "1024",
					"uploadSpeed":     "0",
					"connections":     "1",
					"files":           []map[string]string{{"path": outFile}},
				},
			})
		case "aria2.changeGlobalOption":
			_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": "enxame", "result": "OK"})
		}
	}))
	defer mockRPC.Close()

	a2 := engine.NewAria2Engine(mockRPC.URL, "rpc-secret", mockRPC.Client())
	a2.PollPeriod = 10 * time.Millisecond
	if a2.Name() != "aria2" || len(a2.Capabilities()) == 0 {
		t.Fatal("unexpected aria2 metadata")
	}
	if err := a2.SetGlobalLimits(context.Background(), 1024, 512); err != nil {
		t.Fatalf("set global limits: %v", err)
	}
	res, err := a2.Download(context.Background(), engine.DownloadRequest{
		JobID:        "a2-1",
		SourceType:   domain.SourceHTTP,
		SourceURI:    "http://example.invalid/aria.bin",
		Name:         "aria.bin",
		WorkDir:      workDir,
		MaxDownBps:   4096,
		MaxUpBps:     1024,
		MaxSeedRatio: 1.0,
	}, func(engine.ProgressSnapshot) {})
	if err != nil || res.PrimaryPath != outFile || res.TotalBytes != 22 {
		t.Fatalf("aria2 URI download failed: %+v err=%v", res, err)
	}

	// Also test addTorrent path
	polls = 0
	resT, err := a2.Download(context.Background(), engine.DownloadRequest{
		JobID:        "a2-2",
		SourceType:   domain.SourceTorrent,
		TorrentBytes: []byte("d4:infod4:name1:xee"),
		Name:         "aria.bin",
		WorkDir:      workDir,
	}, nil)
	if err != nil || resT.TotalBytes != 22 {
		t.Fatalf("aria2 torrent download failed: %+v err=%v", resT, err)
	}

	// Aria2 RPC error path + BencodeEncode extra types + LocalTracker stopped/invalid + yt-dlp missing
	errRPC := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"jsonrpc": "2.0", "id": "enxame",
			"error": map[string]any{"code": -1, "message": "boom"},
		})
	}))
	defer errRPC.Close()
	a2Err := engine.NewAria2Engine(errRPC.URL, "", errRPC.Client())
	if _, err := a2Err.Download(context.Background(), engine.DownloadRequest{
		JobID: "a2-err", SourceType: domain.SourceHTTP, SourceURI: "http://example.invalid/x", WorkDir: workDir,
	}, nil); err == nil {
		t.Fatal("expected aria2 RPC error")
	}

	if _, err := engine.BencodeEncode(map[string]any{"i": 1, "u": uint64(2), "b": []byte("hi")}); err != nil {
		t.Fatalf("bencode encode extra types: %v", err)
	}
	if _, err := engine.BencodeEncode(struct{}{}); err == nil {
		t.Fatal("expected unsupported type error")
	}

	trSrv := httptest.NewServer(engine.NewLocalTracker())
	defer trSrv.Close()
	var ih, pid [20]byte
	_, _, _ = engine.AnnounceHTTP(context.Background(), trSrv.Client(), trSrv.URL+"/announce", engine.AnnounceParams{InfoHash: ih, PeerID: pid, Port: 6881, Event: "started"})
	_, _, _ = engine.AnnounceHTTP(context.Background(), trSrv.Client(), trSrv.URL+"/announce", engine.AnnounceParams{InfoHash: ih, PeerID: pid, Port: 6881, Event: "stopped"})
	if _, _, err := engine.AnnounceHTTP(context.Background(), trSrv.Client(), "udp://unsupported", engine.AnnounceParams{}); err == nil {
		t.Fatal("expected unsupported tracker scheme error")
	}
	ytMissing := &engine.YTDLPDownloader{Bin: ""}
	if ytMissing.Available() {
		t.Fatal("expected unavailable yt-dlp")
	}
	if _, err := ytMissing.Download(context.Background(), engine.DownloadRequest{WorkDir: workDir}, nil); err == nil {
		t.Fatal("expected error from unavailable yt-dlp")
	}
}
