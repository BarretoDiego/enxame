package engine

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"time"

	"github.com/selfstream-hub/enxame/internal/domain"
)

// Aria2Engine delegates downloads to a local aria2c daemon over JSON-RPC 2.0 (127.0.0.1:6800).
// Optional high-performance engine for homelab/RPi users who want full DHT/PEX/uTP/FTP/Metalink
// with ultra-low RSS (~10 MB) while keeping Enxame's mesh orchestration and security model.
type Aria2Engine struct {
	RPCURL     string
	Secret     string
	Client     *http.Client
	PollPeriod time.Duration
}

// NewAria2Engine creates an aria2 JSON-RPC 2.0 adapter.
func NewAria2Engine(rpcURL, secret string, client *http.Client) *Aria2Engine {
	if rpcURL == "" {
		rpcURL = "http://127.0.0.1:6800/jsonrpc"
	}
	if client == nil {
		client = &http.Client{Timeout: 10 * time.Second}
	}
	return &Aria2Engine{
		RPCURL:     rpcURL,
		Secret:     secret,
		Client:     client,
		PollPeriod: 500 * time.Millisecond,
	}
}

// Name returns the engine identifier.
func (a *Aria2Engine) Name() string { return "aria2" }

// Capabilities lists supported aria2 protocols.
func (a *Aria2Engine) Capabilities() []string {
	return []string{"http", "https", "ftp", "torrent", "magnet", "dht", "metalink", "sha256"}
}

type rpcRequest struct {
	JSONRPC string `json:"jsonrpc"`
	ID      string `json:"id"`
	Method  string `json:"method"`
	Params  []any  `json:"params"`
}

type rpcResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      string          `json:"id"`
	Result  json.RawMessage `json:"result"`
	Error   *struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
	} `json:"error,omitempty"`
}

func (a *Aria2Engine) call(ctx context.Context, method string, params ...any) (json.RawMessage, error) {
	fullParams := make([]any, 0, len(params)+1)
	if a.Secret != "" {
		fullParams = append(fullParams, "token:"+a.Secret)
	}
	fullParams = append(fullParams, params...)

	payload, err := json.Marshal(rpcRequest{
		JSONRPC: "2.0",
		ID:      "enxame",
		Method:  method,
		Params:  fullParams,
	})
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, a.RPCURL, bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := a.Client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1024*1024))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("aria2 RPC HTTP %d: %s", resp.StatusCode, string(body))
	}
	var parsed rpcResponse
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, err
	}
	if parsed.Error != nil {
		return nil, fmt.Errorf("aria2 RPC error %d: %s", parsed.Error.Code, parsed.Error.Message)
	}
	return parsed.Result, nil
}

// SetGlobalLimits updates aria2's global download/upload caps dynamically.
func (a *Aria2Engine) SetGlobalLimits(ctx context.Context, maxDownBps, maxUpBps int64) error {
	opts := map[string]string{
		"max-overall-download-limit": strconv.FormatInt(maxDownBps, 10),
		"max-overall-upload-limit":   strconv.FormatInt(maxUpBps, 10),
	}
	_, err := a.call(ctx, "aria2.changeGlobalOption", opts)
	return err
}

// Download submits a URI or .torrent to aria2 and polls progress until completion or cancellation.
func (a *Aria2Engine) Download(ctx context.Context, req DownloadRequest, onProgress ProgressFunc) (DownloadResult, error) {
	opts := map[string]string{
		"dir": req.WorkDir,
	}
	if req.Name != "" && req.SourceType == domain.SourceHTTP {
		opts["out"] = SanitizeFilename(req.Name)
	}
	if req.MaxDownBps > 0 {
		opts["max-download-limit"] = strconv.FormatInt(req.MaxDownBps, 10)
	}
	if req.MaxUpBps > 0 {
		opts["max-upload-limit"] = strconv.FormatInt(req.MaxUpBps, 10)
	}
	if req.MaxSeedRatio >= 0 {
		opts["seed-ratio"] = fmt.Sprintf("%.2f", req.MaxSeedRatio)
	}

	var rawGID json.RawMessage
	var err error
	if len(req.TorrentBytes) > 0 {
		b64 := base64.StdEncoding.EncodeToString(req.TorrentBytes)
		rawGID, err = a.call(ctx, "aria2.addTorrent", b64, []string{}, opts)
	} else {
		rawGID, err = a.call(ctx, "aria2.addUri", []string{req.SourceURI}, opts)
	}
	if err != nil {
		return DownloadResult{}, err
	}
	var gid string
	if err := json.Unmarshal(rawGID, &gid); err != nil || gid == "" {
		return DownloadResult{}, errors.New("aria2 returned empty GID")
	}

	poll := a.PollPeriod
	if poll <= 0 {
		poll = 500 * time.Millisecond
	}
	ticker := time.NewTicker(poll)
	defer ticker.Stop()

	for {
		rawStatus, err := a.call(ctx, "aria2.tellStatus", gid)
		if err != nil {
			return DownloadResult{}, err
		}
		var st struct {
			Status          string `json:"status"`
			TotalLength     string `json:"totalLength"`
			CompletedLength string `json:"completedLength"`
			UploadLength    string `json:"uploadLength"`
			DownloadSpeed   string `json:"downloadSpeed"`
			UploadSpeed     string `json:"uploadSpeed"`
			Connections     string `json:"connections"`
			ErrorMessage    string `json:"errorMessage"`
			Files           []struct {
				Path string `json:"path"`
			} `json:"files"`
		}
		if err := json.Unmarshal(rawStatus, &st); err != nil {
			return DownloadResult{}, err
		}

		total, _ := strconv.ParseInt(st.TotalLength, 10, 64)
		completed, _ := strconv.ParseInt(st.CompletedLength, 10, 64)
		uploaded, _ := strconv.ParseInt(st.UploadLength, 10, 64)
		downBps, _ := strconv.ParseInt(st.DownloadSpeed, 10, 64)
		upBps, _ := strconv.ParseInt(st.UploadSpeed, 10, 64)
		peers, _ := strconv.Atoi(st.Connections)

		prog := 0.0
		if total > 0 {
			prog = float64(completed) / float64(total)
		}

		if onProgress != nil {
			state := domain.JobDownloading
			if st.Status == "paused" {
				state = domain.JobPaused
			}
			onProgress(ProgressSnapshot{
				State:           state,
				Name:            req.Name,
				Progress:        prog,
				TotalBytes:      total,
				DownloadedBytes: completed,
				UploadedBytes:   uploaded,
				DownloadBps:     downBps,
				UploadBps:       upBps,
				Peers:           peers,
				SeedRatio:       domain.ComputeSeedRatio(completed, uploaded),
			})
		}

		switch st.Status {
		case "complete":
			files := make([]string, 0, len(st.Files))
			for _, f := range st.Files {
				if f.Path != "" {
					files = append(files, f.Path)
				}
			}
			if len(files) == 0 {
				return DownloadResult{}, errors.New("aria2 completed with no output files")
			}
			digest, size, err := HashFileSHA256(files[0])
			if err != nil {
				return DownloadResult{}, err
			}
			return DownloadResult{
				Name:            req.Name,
				PrimaryPath:     files[0],
				Files:           files,
				TotalBytes:      size,
				DownloadedBytes: completed,
				UploadedBytes:   uploaded,
				SHA256:          digest,
			}, nil
		case "error":
			return DownloadResult{}, fmt.Errorf("aria2 error: %s", st.ErrorMessage)
		case "removed":
			return DownloadResult{}, context.Canceled
		}

		select {
		case <-ctx.Done():
			_, _ = a.call(context.Background(), "aria2.forceRemove", gid)
			return DownloadResult{}, ctx.Err()
		case <-ticker.C:
		}
	}
}
