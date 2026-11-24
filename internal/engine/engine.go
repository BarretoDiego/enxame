package engine

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/selfstream-hub/enxame/internal/domain"
)

// DownloadRequest describes a single download execution inside enxame-node.
type DownloadRequest struct {
	JobID        string
	SourceType   domain.SourceType
	SourceURI    string
	TorrentBytes []byte
	Name         string
	WorkDir      string
	MaxDownBps   int64
	MaxUpBps     int64
	MaxSeedRatio float64
}

// DownloadResult describes the completed artifact(s) produced by an engine.
type DownloadResult struct {
	Name            string
	PrimaryPath     string
	Files           []string
	TotalBytes      int64
	DownloadedBytes int64
	UploadedBytes   int64
	SHA256          string
}

// ProgressSnapshot carries incremental download telemetry.
type ProgressSnapshot struct {
	State           domain.JobState
	Name            string
	Progress        float64
	TotalBytes      int64
	DownloadedBytes int64
	UploadedBytes   int64
	DownloadBps     int64
	UploadBps       int64
	Peers           int
	SeedRatio       float64
}

// ProgressFunc receives progress updates during a download.
type ProgressFunc func(ProgressSnapshot)

// Engine is the pluggable download backend interface implemented by the embedded
// native Go engine, the aria2 JSON-RPC adapter, and the optional yt-dlp adapter.
type Engine interface {
	Name() string
	Capabilities() []string
	Download(ctx context.Context, req DownloadRequest, onProgress ProgressFunc) (DownloadResult, error)
}

// TokenBucket implements a lightweight, dynamically reconfigurable bandwidth limiter.
// A rate <= 0 disables throttling.
type TokenBucket struct {
	mu     sync.Mutex
	rate   int64 // bytes/sec
	tokens float64
	last   time.Time
}

// NewTokenBucket creates a token bucket limiter at rateBps bytes/sec (0 = unlimited).
func NewTokenBucket(rateBps int64) *TokenBucket {
	return &TokenBucket{
		rate:   rateBps,
		tokens: float64(rateBps),
		last:   time.Now(),
	}
}

// SetRate updates the maximum rate in bytes/sec dynamically (0 = unlimited).
func (tb *TokenBucket) SetRate(rateBps int64) {
	tb.mu.Lock()
	defer tb.mu.Unlock()
	tb.rate = rateBps
	if rateBps > 0 && tb.tokens > float64(rateBps) {
		tb.tokens = float64(rateBps)
	}
}

// Wait blocks until n bytes are permitted or ctx is canceled.
func (tb *TokenBucket) Wait(ctx context.Context, n int) error {
	if tb == nil || n <= 0 {
		return nil
	}
	remaining := float64(n)
	for remaining > 0 {
		tb.mu.Lock()
		rate := tb.rate
		if rate <= 0 {
			tb.mu.Unlock()
			return nil
		}
		now := time.Now()
		elapsed := now.Sub(tb.last).Seconds()
		tb.last = now
		tb.tokens += elapsed * float64(rate)
		burst := float64(rate)
		if burst < 32*1024 {
			burst = 32 * 1024
		}
		if tb.tokens > burst {
			tb.tokens = burst
		}
		if tb.tokens >= remaining {
			tb.tokens -= remaining
			tb.mu.Unlock()
			return nil
		}
		if tb.tokens > 0 {
			remaining -= tb.tokens
			tb.tokens = 0
		}
		waitSec := remaining / float64(rate)
		if waitSec > 0.25 {
			waitSec = 0.25
		}
		if waitSec < 0.005 {
			waitSec = 0.005
		}
		tb.mu.Unlock()

		timer := time.NewTimer(time.Duration(waitSec * float64(time.Second)))
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
		}
	}
	return nil
}

// HashFileSHA256 computes the lowercase hex SHA-256 digest of a file on disk.
func HashFileSHA256(path string) (string, int64, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", 0, err
	}
	defer f.Close()

	h := sha256.New()
	n, err := io.Copy(h, f)
	if err != nil {
		return "", 0, err
	}
	return hex.EncodeToString(h.Sum(nil)), n, nil
}

// CleanupTempFiles removes stale temporary files (.part, .enxame.tmp) older than maxAge.
func CleanupTempFiles(dir string, maxAge time.Duration, now time.Time) (int, error) {
	if dir == "" {
		return 0, nil
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return 0, nil
		}
		return 0, err
	}
	removed := 0
	for _, entry := range entries {
		name := entry.Name()
		if !strings.HasSuffix(name, ".part") && !strings.HasSuffix(name, ".enxame.tmp") {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		if now.Sub(info.ModTime()) >= maxAge {
			if err := os.RemoveAll(filepath.Join(dir, name)); err == nil {
				removed++
			}
		}
	}
	return removed, nil
}

// SanitizeFilename strips path separators and control chars to keep filenames safe.
func SanitizeFilename(name string) string {
	name = strings.TrimSpace(name)
	name = filepath.Base(name)
	replacer := strings.NewReplacer("/", "_", "\\", "_", "\x00", "", "..", "_")
	name = replacer.Replace(name)
	if name == "" || name == "." || name == "_" {
		return "download.bin"
	}
	return name
}
