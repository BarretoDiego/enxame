package engine

import (
	"context"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/selfstream-hub/enxame/internal/domain"
)

// HTTPDownloader implements resumable, throttled HTTP/HTTPS downloads in pure Go.
type HTTPDownloader struct {
	Client *http.Client
}

// NewHTTPDownloader creates an HTTPDownloader with sane transport defaults.
func NewHTTPDownloader(client *http.Client) *HTTPDownloader {
	if client == nil {
		client = &http.Client{
			Transport: &http.Transport{
				Proxy:               http.ProxyFromEnvironment,
				MaxIdleConns:        16,
				IdleConnTimeout:     30 * time.Second,
				TLSHandshakeTimeout: 10 * time.Second,
			},
		}
	}
	return &HTTPDownloader{Client: client}
}

// Download fetches an HTTP/HTTPS URL into req.WorkDir with automatic Range resume and SHA-256 hashing.
func (d *HTTPDownloader) Download(ctx context.Context, req DownloadRequest, onProgress ProgressFunc) (DownloadResult, error) {
	parsed, err := url.Parse(req.SourceURI)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return DownloadResult{}, fmt.Errorf("invalid HTTP/HTTPS URL: %q", req.SourceURI)
	}
	if err := os.MkdirAll(req.WorkDir, 0o750); err != nil {
		return DownloadResult{}, err
	}

	filename := strings.TrimSpace(req.Name)
	if filename == "" {
		base := path.Base(parsed.Path)
		if base != "" && base != "/" && base != "." {
			filename = base
		} else {
			filename = "download-" + req.JobID + ".bin"
		}
	}
	filename = SanitizeFilename(filename)

	partPath := filepath.Join(req.WorkDir, filename+".part")
	var existingSize int64
	if st, err := os.Stat(partPath); err == nil && !st.IsDir() {
		existingSize = st.Size()
	}

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, req.SourceURI, nil)
	if err != nil {
		return DownloadResult{}, err
	}
	httpReq.Header.Set("User-Agent", "Enxame/0.1 (+https://github.com/BarretoDiego/enxame)")
	if existingSize > 0 {
		httpReq.Header.Set("Range", fmt.Sprintf("bytes=%d-", existingSize))
	}

	resp, err := d.Client.Do(httpReq)
	if err != nil {
		return DownloadResult{}, err
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusRequestedRangeNotSatisfiable && existingSize > 0 {
		_ = resp.Body.Close()
		if err := os.Remove(partPath); err != nil {
			return DownloadResult{}, fmt.Errorf("reset partial download: %w", err)
		}
		return d.Download(ctx, req, onProgress)
	}
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
		return DownloadResult{}, fmt.Errorf("HTTP %d downloading %s", resp.StatusCode, req.SourceURI)
	}

	// Honor Content-Disposition filename when req.Name was not explicitly set.
	if strings.TrimSpace(req.Name) == "" {
		if cd := resp.Header.Get("Content-Disposition"); cd != "" {
			if _, params, err := mime.ParseMediaType(cd); err == nil && params["filename"] != "" {
				filename = SanitizeFilename(params["filename"])
			}
		}
	}

	var totalBytes int64
	resuming := resp.StatusCode == http.StatusPartialContent && existingSize > 0
	if resuming {
		if cr := resp.Header.Get("Content-Range"); cr != "" {
			if idx := strings.LastIndex(cr, "/"); idx >= 0 {
				if total, err := strconv.ParseInt(cr[idx+1:], 10, 64); err == nil {
					totalBytes = total
				}
			}
		}
		if totalBytes == 0 && resp.ContentLength > 0 {
			totalBytes = existingSize + resp.ContentLength
		}
	} else {
		existingSize = 0
		if resp.ContentLength > 0 {
			totalBytes = resp.ContentLength
		}
	}

	openFlags := os.O_CREATE | os.O_WRONLY
	if resuming {
		openFlags |= os.O_APPEND
	} else {
		openFlags |= os.O_TRUNC
	}
	outFile, err := os.OpenFile(partPath, openFlags, 0o640)
	if err != nil {
		return DownloadResult{}, err
	}

	limiter := NewTokenBucket(req.MaxDownBps)
	buf := make([]byte, 32*1024)
	downloaded := existingSize
	windowBytes := int64(0)
	windowStart := time.Now()
	lastReport := time.Time{}

	report := func(force bool) {
		if onProgress == nil {
			return
		}
		now := time.Now()
		if !force && now.Sub(lastReport) < 200*time.Millisecond {
			return
		}
		dt := now.Sub(windowStart).Seconds()
		var bps int64
		if dt > 0.05 {
			bps = int64(float64(windowBytes) / dt)
			if dt >= 1.0 {
				windowBytes = 0
				windowStart = now
			}
		}
		var progress float64
		if totalBytes > 0 {
			progress = float64(downloaded) / float64(totalBytes)
			if progress > 1 {
				progress = 1
			}
		}
		onProgress(ProgressSnapshot{
			State:           domain.JobDownloading,
			Name:            filename,
			Progress:        progress,
			TotalBytes:      totalBytes,
			DownloadedBytes: downloaded,
			DownloadBps:     bps,
		})
		lastReport = now
	}

	report(true)
	for {
		n, readErr := resp.Body.Read(buf)
		if n > 0 {
			if err := limiter.Wait(ctx, n); err != nil {
				_ = outFile.Close()
				return DownloadResult{}, err
			}
			if _, wErr := outFile.Write(buf[:n]); wErr != nil {
				_ = outFile.Close()
				return DownloadResult{}, wErr
			}
			downloaded += int64(n)
			windowBytes += int64(n)
			report(false)
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			_ = outFile.Close()
			return DownloadResult{}, readErr
		}
	}
	if err := outFile.Close(); err != nil {
		return DownloadResult{}, err
	}

	if totalBytes <= 0 {
		totalBytes = downloaded
	}

	finalPath := filepath.Join(req.WorkDir, filename)
	if err := os.Rename(partPath, finalPath); err != nil {
		return DownloadResult{}, err
	}

	digest, size, err := HashFileSHA256(finalPath)
	if err != nil {
		return DownloadResult{}, err
	}

	report(true)
	return DownloadResult{
		Name:            filename,
		PrimaryPath:     finalPath,
		Files:           []string{finalPath},
		TotalBytes:      size,
		DownloadedBytes: size,
		SHA256:          digest,
	}, nil
}
