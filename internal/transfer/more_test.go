package transfer_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/selfstream-hub/enxame/internal/domain"
	"github.com/selfstream-hub/enxame/internal/transfer"
)

type failingReader struct{}

func (failingReader) Read([]byte) (int, error) { return 0, errors.New("boom") }

func TestDeliverCopyAcrossDirsAndFailures(t *testing.T) {
	tmp := t.TempDir()
	src := filepath.Join(tmp, "src", "a.bin")
	if err := os.MkdirAll(filepath.Dir(src), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(src, []byte("payload"), 0o640); err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(tmp, "dst")
	res, err := transfer.Deliver(context.Background(), transfer.DeliverRequest{
		SourcePath: src, DestType: domain.DestLocal, LocalRoot: root, DestSubpath: "x",
	})
	if err != nil || res.Bytes != 7 {
		t.Fatalf("deliver: %+v %v", res, err)
	}
	if _, err := os.Stat(src); !os.IsNotExist(err) {
		t.Fatalf("source must be removed after verified move: %v", err)
	}

	// Source vanished => copy error.
	if _, err := transfer.Deliver(context.Background(), transfer.DeliverRequest{
		SourcePath: src, ExpectedSHA256: strings.Repeat("0", 64), DestType: domain.DestLocal, LocalRoot: root,
	}); err == nil {
		t.Fatal("expected error for missing source")
	}

	// Wrong expected hash => ErrHashMismatch and destination removed.
	src2 := filepath.Join(tmp, "b.bin")
	_ = os.WriteFile(src2, []byte("data"), 0o640)
	_, err = transfer.Deliver(context.Background(), transfer.DeliverRequest{
		SourcePath: src2, ExpectedSHA256: strings.Repeat("0", 64), DestType: domain.DestLocal, LocalRoot: root,
	})
	if !errors.Is(err, transfer.ErrHashMismatch) {
		t.Fatalf("want ErrHashMismatch, got %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "b.bin")); !os.IsNotExist(err) {
		t.Fatal("corrupt destination must be removed")
	}
}

func TestReceiveStreamErrorPaths(t *testing.T) {
	root := t.TempDir()
	base := transfer.ReceiveConfig{LocalRoot: root, DestType: domain.DestLocal, Filename: "f.bin"}

	if _, err := transfer.ReceiveStream(failingReader{}, base); err == nil {
		t.Fatal("expected read error")
	}
	if _, err := os.Stat(filepath.Join(root, "f.bin.enxame.tmp")); !os.IsNotExist(err) {
		t.Fatal("temp must be cleaned on read error")
	}

	bad := base
	bad.ExpectedHash = strings.Repeat("a", 64)
	if _, err := transfer.ReceiveStream(strings.NewReader("hello"), bad); !errors.Is(err, transfer.ErrHashMismatch) {
		t.Fatalf("want mismatch, got %v", err)
	}

	mnt := base
	mnt.DestType = domain.DestMount
	if _, err := transfer.ReceiveStream(strings.NewReader("x"), mnt); err == nil {
		t.Fatal("mount without target must fail")
	}

	trav := base
	trav.DestSubpath = "../escape"
	if _, err := transfer.ReceiveStream(strings.NewReader("x"), trav); err == nil {
		t.Fatal("path traversal must be rejected")
	}

	ok := base
	ok.Filename = ".."
	res, err := transfer.ReceiveStream(strings.NewReader("ok"), ok)
	if err != nil || filepath.Base(res.FinalPath) != "download.bin" || filepath.Dir(res.FinalPath) != root {
		t.Fatalf("sanitized receive: %+v %v", res, err)
	}
}
