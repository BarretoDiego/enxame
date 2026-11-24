package engine

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"github.com/selfstream-hub/enxame/internal/domain"
)

var ytdlpPctRe = regexp.MustCompile(`(\d+(?:\.\d+)?)%`)

// YTDLPDownloader optionally delegates video/direct-link jobs to yt-dlp when installed on a node.
type YTDLPDownloader struct {
	Bin string
}

// NewYTDLPDownloader locates yt-dlp in PATH unless bin is explicitly set.
func NewYTDLPDownloader(bin string) *YTDLPDownloader {
	if bin == "" {
		if found, err := exec.LookPath("yt-dlp"); err == nil {
			bin = found
		}
	}
	return &YTDLPDownloader{Bin: bin}
}

// Available reports whether a yt-dlp executable is available on this node.
func (y *YTDLPDownloader) Available() bool {
	return y != nil && y.Bin != ""
}

// Download runs yt-dlp with safe flags into req.WorkDir and hashes the resulting file.
func (y *YTDLPDownloader) Download(ctx context.Context, req DownloadRequest, onProgress ProgressFunc) (DownloadResult, error) {
	if !y.Available() {
		return DownloadResult{}, errors.New("yt-dlp is not installed on this node")
	}
	if err := os.MkdirAll(req.WorkDir, 0o750); err != nil {
		return DownloadResult{}, err
	}
	outTpl := filepath.Join(req.WorkDir, "%(title).120s.%(ext)s")
	if strings.TrimSpace(req.Name) != "" {
		outTpl = filepath.Join(req.WorkDir, SanitizeFilename(req.Name))
	}

	args := []string{
		"--newline",
		"--no-playlist",
		"--print", "after_move:filepath",
		"-o", outTpl,
	}
	if req.MaxDownBps > 0 {
		args = append(args, "--limit-rate", fmt.Sprintf("%d", req.MaxDownBps))
	}
	args = append(args, "--", req.SourceURI)

	cmd := exec.CommandContext(ctx, y.Bin, args...)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return DownloadResult{}, err
	}
	if err := cmd.Start(); err != nil {
		return DownloadResult{}, err
	}

	var lastFile string
	sc := bufio.NewScanner(stdout)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if strings.HasPrefix(line, "[download]") {
			if m := ytdlpPctRe.FindStringSubmatch(line); len(m) == 2 {
				if pct, err := strconv.ParseFloat(m[1], 64); err == nil && onProgress != nil {
					onProgress(ProgressSnapshot{
						State:    domain.JobDownloading,
						Name:     req.Name,
						Progress: pct / 100.0,
					})
				}
			}
		} else if line != "" && filepath.IsAbs(line) {
			lastFile = line
		}
	}
	if err := cmd.Wait(); err != nil {
		return DownloadResult{}, fmt.Errorf("yt-dlp failed: %w", err)
	}
	if lastFile == "" {
		entries, err := os.ReadDir(req.WorkDir)
		if err != nil || len(entries) == 0 {
			return DownloadResult{}, errors.New("yt-dlp produced no output file")
		}
		lastFile = filepath.Join(req.WorkDir, entries[0].Name())
	}
	digest, size, err := HashFileSHA256(lastFile)
	if err != nil {
		return DownloadResult{}, err
	}
	return DownloadResult{
		Name:            filepath.Base(lastFile),
		PrimaryPath:     lastFile,
		Files:           []string{lastFile},
		TotalBytes:      size,
		DownloadedBytes: size,
		SHA256:          digest,
	}, nil
}
