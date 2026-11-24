package transfer_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/selfstream-hub/enxame/internal/domain"
	"github.com/selfstream-hub/enxame/internal/engine"
	"github.com/selfstream-hub/enxame/internal/transfer"
)

func TestDeliverLocalSuiteInboxMountAndRclone(t *testing.T) {
	tmp := t.TempDir()
	content := []byte("verified selfstream payload 2026")

	// 1. Local destination
	src1 := filepath.Join(tmp, "work1.bin")
	_ = os.WriteFile(src1, content, 0o640)
	localRoot := filepath.Join(tmp, "local-out")
	res1, err := transfer.Deliver(context.Background(), transfer.DeliverRequest{
		SourcePath:  src1,
		Filename:    "movie.mkv",
		DestType:    domain.DestLocal,
		DestSubpath: "2026",
		LocalRoot:   localRoot,
	})
	if err != nil {
		t.Fatalf("local deliver: %v", err)
	}
	if res1.FinalPath != filepath.Join(localRoot, "2026", "movie.mkv") {
		t.Fatalf("unexpected local path: %s", res1.FinalPath)
	}

	// 2. Suite Inbox destination (Matinê -> cinemateca/inbox)
	src2 := filepath.Join(tmp, "work2.bin")
	_ = os.WriteFile(src2, content, 0o640)
	suiteRoot := filepath.Join(tmp, "suite-data")
	res2, err := transfer.Deliver(context.Background(), transfer.DeliverRequest{
		SourcePath:     src2,
		Filename:       "classic.mkv",
		ExpectedSHA256: res1.SHA256,
		DestType:       domain.DestSuiteInbox,
		SuiteApp:       "matine",
		SuiteDataRoot:  suiteRoot,
	})
	if err != nil {
		t.Fatalf("suite inbox deliver: %v", err)
	}
	wantInbox := filepath.Join(suiteRoot, "cinemateca", "inbox", "classic.mkv")
	if res2.FinalPath != wantInbox || res2.SHA256 != res1.SHA256 {
		t.Fatalf("unexpected inbox result: %+v", res2)
	}

	// 3. Mount destination (SMB/NFS) + missing mount error
	src3 := filepath.Join(tmp, "work3.bin")
	_ = os.WriteFile(src3, content, 0o640)
	mountDir := filepath.Join(tmp, "mnt-nas")
	_ = os.MkdirAll(mountDir, 0o750)
	res3, err := transfer.Deliver(context.Background(), transfer.DeliverRequest{
		SourcePath: src3,
		Filename:   "backup.tar",
		DestType:   domain.DestMount,
		DestTarget: mountDir,
	})
	if err != nil || res3.FinalPath != filepath.Join(mountDir, "backup.tar") {
		t.Fatalf("mount deliver: %+v err=%v", res3, err)
	}
	if _, err := transfer.Deliver(context.Background(), transfer.DeliverRequest{
		SourcePath: res3.FinalPath,
		DestType:   domain.DestMount,
		DestTarget: filepath.Join(tmp, "does-not-exist"),
	}); err == nil {
		t.Fatal("expected error for missing mount dir")
	}

	// 4. Rclone delivery using mock rclone script + invalid remote validation
	fakeRclone := filepath.Join(tmp, "rclone")
	_ = os.WriteFile(fakeRclone, []byte("#!/bin/sh\nexit 0\n"), 0o755)
	resRclone, err := transfer.Deliver(context.Background(), transfer.DeliverRequest{
		SourcePath:  res3.FinalPath,
		Filename:    "backup.tar",
		DestType:    domain.DestRclone,
		DestTarget:  "gdrive:archives",
		DestSubpath: "2026",
		RcloneBin:   fakeRclone,
	})
	if err != nil || resRclone.FinalPath != "gdrive:archives/2026/backup.tar" {
		t.Fatalf("rclone deliver failed: %+v err=%v", resRclone, err)
	}
	if _, err := transfer.Deliver(context.Background(), transfer.DeliverRequest{
		SourcePath: res3.FinalPath,
		DestType:   domain.DestRclone,
		DestTarget: "--evil-flag",
		RcloneBin:  fakeRclone,
	}); err == nil {
		t.Fatal("expected error for invalid rclone remote")
	}

	// 5. Hash mismatch rejected and cleans destination
	srcBad := filepath.Join(tmp, "work-bad.bin")
	_ = os.WriteFile(srcBad, content, 0o640)
	_, err = transfer.Deliver(context.Background(), transfer.DeliverRequest{
		SourcePath:     srcBad,
		Filename:       "corrupt.bin",
		ExpectedSHA256: "0000000000000000000000000000000000000000000000000000000000000000",
		DestType:       domain.DestLocal,
		LocalRoot:      localRoot,
	})
	if !errors.Is(err, transfer.ErrHashMismatch) {
		t.Fatalf("expected ErrHashMismatch, got %v", err)
	}
	if _, statErr := os.Stat(filepath.Join(localRoot, "corrupt.bin")); !os.IsNotExist(statErr) {
		t.Fatal("corrupt destination file should have been removed")
	}

	// 6. Error branches: missing node URL, unknown dest type
	if _, err := transfer.Deliver(context.Background(), transfer.DeliverRequest{
		SourcePath: res3.FinalPath,
		DestType:   domain.DestNode,
	}); err == nil {
		t.Fatal("expected error for DestNode without targetNodeUrl")
	}
	if _, err := transfer.Deliver(context.Background(), transfer.DeliverRequest{
		SourcePath: res3.FinalPath,
		DestType:   "invalid",
	}); err == nil {
		t.Fatal("expected error for unsupported dest type")
	}
}

func TestCrossNodeTransferAndIntegrityCheck(t *testing.T) {
	tmp := t.TempDir()
	suiteRoot := filepath.Join(tmp, "remote-suite-data")
	recvLocal := filepath.Join(tmp, "remote-local")
	recvMount := filepath.Join(tmp, "remote-mount")
	_ = os.MkdirAll(recvMount, 0o750)
	payload := []byte("cross-node-mesh-transfer-payload-sha256-checked")

	src := filepath.Join(tmp, "dl.flac")
	_ = os.WriteFile(src, payload, 0o640)
	wantHash, _, _ := engine.HashFileSHA256(src)

	receiver := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer secret-node-token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		res, err := transfer.ReceiveStream(r.Body, transfer.ReceiveConfig{
			LocalRoot:     recvLocal,
			SuiteDataRoot: suiteRoot,
			DestType:      domain.DestinationType(r.Header.Get("X-Enxame-Dest-Type")),
			DestTarget:    r.Header.Get("X-Enxame-Dest-Target"),
			DestSubpath:   r.Header.Get("X-Enxame-Dest-Subpath"),
			SuiteApp:      r.Header.Get("X-Enxame-Suite-App"),
			Filename:      r.Header.Get("X-Enxame-Filename"),
			ExpectedHash:  r.Header.Get("X-Content-SHA256"),
		})
		if err != nil {
			status := http.StatusBadRequest
			if errors.Is(err, transfer.ErrHashMismatch) {
				status = http.StatusUnprocessableEntity
			}
			w.WriteHeader(status)
			_, _ = w.Write([]byte(err.Error()))
			return
		}
		_ = json.NewEncoder(w).Encode(res)
	}))
	defer receiver.Close()

	// Valid cross-node transfer into remote Vitrola inbox
	res, err := transfer.Deliver(context.Background(), transfer.DeliverRequest{
		SourcePath:      src,
		Filename:        "album.flac",
		ExpectedSHA256:  wantHash,
		DestType:        domain.DestSuiteInbox,
		SuiteApp:        "vitrola",
		TargetNodeURL:   receiver.URL,
		TargetNodeToken: "secret-node-token",
		HTTPClient:      receiver.Client(),
	})
	if err != nil {
		t.Fatalf("cross-node deliver failed: %v", err)
	}
	wantPath := filepath.Join(suiteRoot, "discoteca", "inbox", "album.flac")
	if res.FinalPath != wantPath || res.SHA256 != wantHash {
		t.Fatalf("unexpected remote deliver result: %+v", res)
	}
	gotBytes, err := os.ReadFile(wantPath)
	if err != nil || !bytes.Equal(gotBytes, payload) {
		t.Fatal("received bytes mismatch")
	}

	// DestNode transfer to remote local folder
	srcNode := filepath.Join(tmp, "dl2.bin")
	_ = os.WriteFile(srcNode, payload, 0o640)
	resNode, err := transfer.Deliver(context.Background(), transfer.DeliverRequest{
		SourcePath:      srcNode,
		Filename:        "dl2.bin",
		ExpectedSHA256:  wantHash,
		DestType:        domain.DestNode,
		TargetNodeURL:   receiver.URL,
		TargetNodeToken: "secret-node-token",
		HTTPClient:      receiver.Client(),
	})
	if err != nil || resNode.FinalPath != filepath.Join(recvLocal, "dl2.bin") {
		t.Fatalf("DestNode deliver failed: %+v err=%v", resNode, err)
	}

	// ReceiveStream into DestMount & Local
	resMount, err := transfer.ReceiveStream(bytes.NewReader(payload), transfer.ReceiveConfig{
		DestType:     domain.DestMount,
		DestTarget:   recvMount,
		Filename:     "mounted.bin",
		ExpectedHash: wantHash,
	})
	if err != nil || resMount.FinalPath != filepath.Join(recvMount, "mounted.bin") {
		t.Fatalf("ReceiveStream mount failed: %+v err=%v", resMount, err)
	}

	// Tampered hash rejected by ReceiveStream
	_, err = transfer.ReceiveStream(bytes.NewReader(payload), transfer.ReceiveConfig{
		LocalRoot:    recvLocal,
		DestType:     domain.DestLocal,
		Filename:     "bad.bin",
		ExpectedHash: "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
	})
	if !errors.Is(err, transfer.ErrHashMismatch) {
		t.Fatalf("expected ErrHashMismatch from ReceiveStream, got %v", err)
	}

	// Unauthorized cross-node transfer fails cleanly
	srcUnauth := filepath.Join(tmp, "unauth.bin")
	_ = os.WriteFile(srcUnauth, payload, 0o640)
	if _, err := transfer.Deliver(context.Background(), transfer.DeliverRequest{
		SourcePath:      srcUnauth,
		Filename:        "unauth.bin",
		DestType:        domain.DestNode,
		TargetNodeURL:   receiver.URL,
		TargetNodeToken: "wrong-token",
		HTTPClient:      receiver.Client(),
	}); err == nil {
		t.Fatal("expected error for unauthorized remote transfer")
	}

	// ReceiveStream mount without target + Deliver missing source + failing rclone
	if _, err := transfer.ReceiveStream(bytes.NewReader(payload), transfer.ReceiveConfig{
		DestType: domain.DestMount, Filename: "x.bin",
	}); err == nil {
		t.Fatal("expected error for mount receive without target")
	}
	if _, err := transfer.Deliver(context.Background(), transfer.DeliverRequest{
		SourcePath: filepath.Join(tmp, "missing.bin"), DestType: domain.DestLocal, LocalRoot: recvLocal,
	}); err == nil {
		t.Fatal("expected error for missing source file")
	}
	failRclone := filepath.Join(tmp, "rclone-fail")
	_ = os.WriteFile(failRclone, []byte("#!/bin/sh\necho boom >&2\nexit 1\n"), 0o755)
	if _, err := transfer.Deliver(context.Background(), transfer.DeliverRequest{
		SourcePath: srcUnauth, DestType: domain.DestRclone, DestTarget: "gdrive:dir", RcloneBin: failRclone,
	}); err == nil {
		t.Fatal("expected error for failing rclone command")
	}
}
