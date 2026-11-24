package engine

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/selfstream-hub/enxame/internal/domain"
)

// NativeEngine is Enxame's default zero-dependency pure-Go download engine.
// It supports HTTP/HTTPS (resumable + throttled), BitTorrent (.torrent & magnet with
// BEP 3 HTTP tracker + BEP 3 TCP peer wire leech/seed + BEP 19 WebSeed), and optional yt-dlp.
type NativeEngine struct {
	HTTP       *HTTPDownloader
	YTDLP      *YTDLPDownloader
	BTListen   string // optional TCP listen address for seeding (default "127.0.0.1:0")
	SeedWait   time.Duration
	HTTPClient *http.Client
}

// NewNativeEngine creates a NativeEngine ready for production or test use.
func NewNativeEngine() *NativeEngine {
	client := &http.Client{Timeout: 30 * time.Second}
	return &NativeEngine{
		HTTP:       NewHTTPDownloader(client),
		YTDLP:      NewYTDLPDownloader(""),
		BTListen:   "127.0.0.1:0",
		SeedWait:   5 * time.Second,
		HTTPClient: client,
	}
}

// Name returns the engine identifier.
func (e *NativeEngine) Name() string { return "native" }

// Capabilities reports supported protocols.
func (e *NativeEngine) Capabilities() []string {
	caps := []string{"http", "https", "torrent", "magnet", "webseed", "sha256"}
	if e.YTDLP != nil && e.YTDLP.Available() {
		caps = append(caps, "ytdlp")
	}
	return caps
}

// Download executes req using the appropriate protocol handler.
func (e *NativeEngine) Download(ctx context.Context, req DownloadRequest, onProgress ProgressFunc) (DownloadResult, error) {
	switch req.SourceType {
	case domain.SourceHTTP:
		return e.HTTP.Download(ctx, req, onProgress)
	case domain.SourceTorrent, domain.SourceMagnet:
		return e.downloadTorrent(ctx, req, onProgress)
	case domain.SourceYTDLP:
		if e.YTDLP == nil || !e.YTDLP.Available() {
			return DownloadResult{}, errors.New("yt-dlp binary not found on this node")
		}
		return e.YTDLP.Download(ctx, req, onProgress)
	default:
		return DownloadResult{}, fmt.Errorf("unsupported source type: %s", req.SourceType)
	}
}

func (e *NativeEngine) downloadTorrent(ctx context.Context, req DownloadRequest, onProgress ProgressFunc) (DownloadResult, error) {
	if err := os.MkdirAll(req.WorkDir, 0o750); err != nil {
		return DownloadResult{}, err
	}

	var meta *TorrentMeta
	var err error
	if len(req.TorrentBytes) > 0 {
		meta, err = ParseTorrent(req.TorrentBytes)
		if err != nil {
			return DownloadResult{}, err
		}
	} else if req.SourceType == domain.SourceMagnet || strings.HasPrefix(strings.ToLower(req.SourceURI), "magnet:") {
		mag, err := ParseMagnet(req.SourceURI)
		if err != nil {
			return DownloadResult{}, err
		}
		// If magnet has a webseed URL, download directly via HTTPDownloader.
		if len(mag.WebSeeds) > 0 {
			httpReq := req
			httpReq.SourceType = domain.SourceHTTP
			httpReq.SourceURI = mag.WebSeeds[0]
			if httpReq.Name == "" {
				httpReq.Name = mag.DisplayName
			}
			return e.HTTP.Download(ctx, httpReq, onProgress)
		}
		return DownloadResult{}, fmt.Errorf(
			"magnet infohash %s requires BEP 9 metadata exchange or webseed (ws=); supply .torrent file or configure --engine=aria2 for DHT/PEX magnet resolution",
			mag.InfoHashHex,
		)
	} else if strings.HasPrefix(req.SourceURI, "http://") || strings.HasPrefix(req.SourceURI, "https://") {
		// Fetch remote .torrent file first
		httpReq, err := http.NewRequestWithContext(ctx, http.MethodGet, req.SourceURI, nil)
		if err != nil {
			return DownloadResult{}, err
		}
		resp, err := e.HTTPClient.Do(httpReq)
		if err != nil {
			return DownloadResult{}, err
		}
		defer resp.Body.Close()
		var buf []byte
		buf, err = readLimited(resp.Body, 4*1024*1024)
		if err != nil {
			return DownloadResult{}, err
		}
		meta, err = ParseTorrent(buf)
		if err != nil {
			return DownloadResult{}, err
		}
	} else {
		return DownloadResult{}, errors.New("torrent job requires torrentB64 bytes, magnet URI, or .torrent URL")
	}

	peerID := GeneratePeerID()
	limiter := NewTokenBucket(req.MaxDownBps)
	started := time.Now()

	report := func(state domain.JobState, downloaded, uploaded int64, peers int) {
		if onProgress == nil {
			return
		}
		dt := time.Since(started).Seconds()
		var downBps int64
		if dt > 0.05 && downloaded > 0 {
			downBps = int64(float64(downloaded) / dt)
		}
		prog := 0.0
		if meta.TotalLength > 0 {
			prog = float64(downloaded) / float64(meta.TotalLength)
			if prog > 1 {
				prog = 1
			}
		}
		onProgress(ProgressSnapshot{
			State:           state,
			Name:            meta.Name,
			Progress:        prog,
			TotalBytes:      meta.TotalLength,
			DownloadedBytes: downloaded,
			UploadedBytes:   uploaded,
			DownloadBps:     downBps,
			Peers:           peers,
			SeedRatio:       domain.ComputeSeedRatio(downloaded, uploaded),
		})
	}

	report(domain.JobDownloading, 0, 0, 0)

	var payload []byte
	var lastErr error

	// 1. Try BEP 3 HTTP trackers -> BEP 3 TCP peers
	for _, tr := range meta.Trackers {
		peers, _, err := AnnounceHTTP(ctx, e.HTTPClient, tr, AnnounceParams{
			InfoHash: meta.InfoHash,
			PeerID:   peerID,
			Port:     6881,
			Left:     meta.TotalLength,
			Event:    "started",
		})
		if err != nil {
			lastErr = err
			continue
		}
		for _, peer := range peers {
			data, err := DownloadTorrentFromPeer(ctx, peer, meta, peerID, limiter, func(dl int64) {
				report(domain.JobDownloading, dl, 0, len(peers))
			})
			if err == nil {
				payload = data
				break
			}
			lastErr = err
		}
		if payload != nil {
			break
		}
	}

	// 2. Fallback to BEP 19 WebSeeds if no tracker peer succeeded
	if payload == nil && len(meta.WebSeeds) > 0 {
		for _, ws := range meta.WebSeeds {
			data, err := DownloadTorrentFromWebSeed(ctx, e.HTTPClient, ws, meta, limiter, func(dl int64) {
				report(domain.JobDownloading, dl, 0, 1)
			})
			if err == nil {
				payload = data
				break
			}
			lastErr = err
		}
	}

	if payload == nil {
		if lastErr == nil {
			lastErr = errors.New("no peers or webseeds available for torrent")
		}
		return DownloadResult{}, fmt.Errorf("torrent download failed: %w", lastErr)
	}

	// Write verified torrent files to WorkDir
	var files []string
	var primaryPath string
	if !meta.IsMultiFile {
		target := filepath.Join(req.WorkDir, meta.Name)
		tmp := target + ".enxame.tmp"
		if err := os.WriteFile(tmp, payload, 0o640); err != nil {
			return DownloadResult{}, err
		}
		if err := os.Rename(tmp, target); err != nil {
			return DownloadResult{}, err
		}
		primaryPath = target
		files = []string{target}
	} else {
		baseDir := filepath.Join(req.WorkDir, meta.Name)
		for _, f := range meta.Files {
			rel := filepath.Join(f.Path...)
			dst, err := domain.SafeJoin(baseDir, rel)
			if err != nil {
				return DownloadResult{}, err
			}
			if err := os.MkdirAll(filepath.Dir(dst), 0o750); err != nil {
				return DownloadResult{}, err
			}
			chunk := payload[f.Offset : f.Offset+f.Length]
			if err := os.WriteFile(dst, chunk, 0o640); err != nil {
				return DownloadResult{}, err
			}
			files = append(files, dst)
		}
		primaryPath = files[0]
	}

	// Optional post-download seeding if MaxSeedRatio > 0 and trackers exist
	var uploadedBytes int64
	if req.MaxSeedRatio > 0 && len(meta.Trackers) > 0 {
		listen := e.BTListen
		if listen == "" {
			listen = "127.0.0.1:0"
		}
		if seeder, err := StartPeerSeeder(listen, meta, payload, req.MaxUpBps); err == nil {
			defer seeder.Close()
			for _, tr := range meta.Trackers {
				_, _, _ = AnnounceHTTP(ctx, e.HTTPClient, tr, AnnounceParams{
					InfoHash:   meta.InfoHash,
					PeerID:     seeder.PeerID(),
					Port:       seeder.Addr().Port,
					Downloaded: meta.TotalLength,
					Left:       0,
					Event:      "completed",
				})
			}
			seedWait := e.SeedWait
			if seedWait <= 0 {
				seedWait = 2 * time.Second
			}
			deadline := time.NewTimer(seedWait)
			tick := time.NewTicker(200 * time.Millisecond)
			defer deadline.Stop()
			defer tick.Stop()
		seedLoop:
			for {
				uploadedBytes = seeder.UploadedBytes()
				report(domain.JobSeeding, meta.TotalLength, uploadedBytes, 1)
				if domain.ShouldStopSeeding(meta.TotalLength, uploadedBytes, req.MaxSeedRatio) {
					break seedLoop
				}
				select {
				case <-ctx.Done():
					break seedLoop
				case <-deadline.C:
					break seedLoop
				case <-tick.C:
				}
			}
			uploadedBytes = seeder.UploadedBytes()
		}
	}

	digest, size, err := HashFileSHA256(primaryPath)
	if err != nil {
		return DownloadResult{}, err
	}

	return DownloadResult{
		Name:            meta.Name,
		PrimaryPath:     primaryPath,
		Files:           files,
		TotalBytes:      size,
		DownloadedBytes: meta.TotalLength,
		UploadedBytes:   uploadedBytes,
		SHA256:          digest,
	}, nil
}

func readLimited(r interface{ Read([]byte) (int, error) }, max int64) ([]byte, error) {
	var out []byte
	buf := make([]byte, 16*1024)
	for {
		n, err := r.Read(buf)
		if n > 0 {
			if int64(len(out)+n) > max {
				return nil, fmt.Errorf("response exceeds %d bytes", max)
			}
			out = append(out, buf[:n]...)
		}
		if err != nil {
			if err.Error() == "EOF" {
				break
			}
			return nil, err
		}
	}
	return out, nil
}
