package transfer_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/selfstream-hub/enxame/internal/domain"
	"github.com/selfstream-hub/enxame/internal/transfer"
)

func TestDeliverRcloneWithFakeBinary(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell stub")
	}
	tmp := t.TempDir()
	src := filepath.Join(tmp, "f.bin")
	_ = os.WriteFile(src, []byte("rc"), 0o640)

	ok := filepath.Join(tmp, "rclone-ok")
	_ = os.WriteFile(ok, []byte("#!/bin/sh\nexit 0\n"), 0o755)
	res, err := transfer.Deliver(context.Background(), transfer.DeliverRequest{
		SourcePath: src, DestType: domain.DestRclone, DestTarget: "remote:bucket/", DestSubpath: "a/b", RcloneBin: ok,
	})
	if err != nil || res.FinalPath != "remote:bucket/a/b/f.bin" {
		t.Fatalf("rclone ok: %+v %v", res, err)
	}

	bad := filepath.Join(tmp, "rclone-bad")
	_ = os.WriteFile(bad, []byte("#!/bin/sh\necho nope >&2\nexit 3\n"), 0o755)
	if _, err := transfer.Deliver(context.Background(), transfer.DeliverRequest{
		SourcePath: src, DestType: domain.DestRclone, DestTarget: "remote:x", RcloneBin: bad,
	}); err == nil {
		t.Fatal("expected rclone failure")
	}
}

func TestPushToNodeErrors(t *testing.T) {
	tmp := t.TempDir()
	src := filepath.Join(tmp, "f.bin")
	_ = os.WriteFile(src, []byte("push"), 0o640)

	for name, h := range map[string]http.HandlerFunc{
		"http500": func(w http.ResponseWriter, _ *http.Request) { http.Error(w, "bad", 500) },
		"badjson": func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte("not json")) },
		"wronghash": func(w http.ResponseWriter, _ *http.Request) {
			_, _ = w.Write([]byte(`{"finalPath":"/x","sha256":"deadbeef","bytes":4}`))
		},
	} {
		srv := httptest.NewServer(h)
		_, err := transfer.Deliver(context.Background(), transfer.DeliverRequest{
			SourcePath: src, DestType: domain.DestSuiteInbox, TargetNodeURL: srv.URL, TargetNodeToken: "t",
		})
		srv.Close()
		if err == nil {
			t.Fatalf("%s: expected error", name)
		}
	}
	// Unreachable node.
	if _, err := transfer.Deliver(context.Background(), transfer.DeliverRequest{
		SourcePath: src, DestType: domain.DestSuiteInbox, TargetNodeURL: "http://127.0.0.1:1",
	}); err == nil {
		t.Fatal("expected connect error")
	}
}
