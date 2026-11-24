package transfer_test

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/selfstream-hub/enxame/internal/domain"
	"github.com/selfstream-hub/enxame/internal/transfer"
)

// TestDeliverInPlaceAndMissingRclone covers the in-place move branch (source already at the
// destination path) plus the "rclone binary missing" branch.
func TestDeliverInPlaceAndMissingRclone(t *testing.T) {
	tmp := t.TempDir()
	payload := []byte("in-place-move-payload")
	src := filepath.Join(tmp, "same.bin")
	if err := os.WriteFile(src, payload, 0o640); err != nil {
		t.Fatalf("write src: %v", err)
	}

	// LocalRoot == dir(src) and no subpath => source path equals destination path.
	res, err := transfer.Deliver(context.Background(), transfer.DeliverRequest{
		SourcePath: src,
		Filename:   "same.bin",
		DestType:   domain.DestLocal,
		LocalRoot:  tmp,
	})
	if err != nil {
		t.Fatalf("in-place deliver: %v", err)
	}
	if res.FinalPath != src || res.Bytes != int64(len(payload)) {
		t.Fatalf("unexpected in-place result: %+v", res)
	}
	if _, err := os.Stat(src); err != nil {
		t.Fatalf("in-place file must be preserved: %v", err)
	}

	// Rclone remote without a colon must be rejected before spawning any process.
	if _, err := transfer.Deliver(context.Background(), transfer.DeliverRequest{
		SourcePath: src, DestType: domain.DestRclone, DestTarget: "nocolon",
	}); err == nil {
		t.Fatal("expected invalid rclone target error")
	}
	// Empty rclone target rejected.
	if _, err := transfer.Deliver(context.Background(), transfer.DeliverRequest{
		SourcePath: src, DestType: domain.DestRclone,
	}); err == nil {
		t.Fatal("expected empty rclone target error")
	}
	// Unknown rclone binary on PATH must fail cleanly.
	t.Setenv("PATH", tmp)
	if _, err := transfer.Deliver(context.Background(), transfer.DeliverRequest{
		SourcePath: src, DestType: domain.DestRclone, DestTarget: "gdrive:backups",
	}); err == nil {
		t.Fatal("expected rclone-not-found error")
	}

	// Empty filename falls back to the source basename.
	res, err = transfer.Deliver(context.Background(), transfer.DeliverRequest{
		SourcePath: src, DestType: domain.DestLocal, LocalRoot: filepath.Join(tmp, "out"),
	})
	if err != nil || res.FinalPath != filepath.Join(tmp, "out", "same.bin") {
		t.Fatalf("basename fallback failed: %+v err=%v", res, err)
	}
}
