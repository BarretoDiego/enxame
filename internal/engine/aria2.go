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
	"path/filepath"
	"strconv"
	"strings"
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
		return nil, &rpcError{Code: parsed.Error.Code, Message: parsed.Error.Message}
	}
	return parsed.Result, nil
}

// rpcError is an error reported by aria2 itself (as opposed to transport errors).
type rpcError struct {
	Code    int
	Message string
}

func (e *rpcError) Error() string { return fmt.Sprintf("aria2 RPC error %d: %s", e.Code, e.Message) }

// aria2ErrDuplicateDownload is aria2's "InfoHash ... is already registered" exit code.
const aria2ErrDuplicateDownload = 12

// findGIDInDir returns the GID of a download aria2 still holds in dir. aria2 runs as
// its own service, so it outlives enxame-node restarts: when the controller
// re-dispatches a job, its torrent is still registered and adding it again fails.
// WorkDir is unique per job, so matching on it never adopts another job's download.
func (a *Aria2Engine) findGIDInDir(ctx context.Context, dir string) (string, bool) {
	want := filepath.Clean(dir)
	keys := []string{"gid", "dir", "followedBy"}
	for _, method := range []string{"aria2.tellActive", "aria2.tellWaiting"} {
		params := []any{keys}
		if method == "aria2.tellWaiting" {
			params = []any{0, 1000, keys}
		}
		raw, err := a.call(ctx, method, params...)
		if err != nil {
			continue
		}
		var list []struct {
			GID        string   `json:"gid"`
			Dir        string   `json:"dir"`
			FollowedBy []string `json:"followedBy"`
		}
		if json.Unmarshal(raw, &list) != nil {
			continue
		}
		for _, d := range list {
			if d.GID != "" && len(d.FollowedBy) == 0 && filepath.Clean(d.Dir) == want {
				return d.GID, true
			}
		}
	}
	return "", false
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
//
// Magnets (and .torrent URLs) first run a metadata GID; aria2 then spawns the real
// download, exposed through "followedBy", which is followed transparently.
// Seeding is disabled (seed-time=0) unless MaxSeedRatio > 0, because the payload
// is moved to its destination right after completion.
func (a *Aria2Engine) Download(ctx context.Context, req DownloadRequest, onProgress ProgressFunc) (DownloadResult, error) {
	opts := map[string]string{
		"dir":            req.WorkDir,
		"follow-torrent": "true",
		// Resume partial files left in WorkDir (same job ID -> same dir) when a
		// job is re-dispatched after an agent restart, instead of renaming and
		// starting over.
		"continue": "true",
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
	if req.MaxSeedRatio > 0 {
		opts["seed-ratio"] = fmt.Sprintf("%.2f", req.MaxSeedRatio)
	} else {
		// aria2 treats seed-ratio=0 as "seed forever"; seed-time=0 stops at 100%.
		opts["seed-time"] = "0"
	}

	var rawGID json.RawMessage
	var err error
	if len(req.TorrentBytes) > 0 {
		b64 := base64.StdEncoding.EncodeToString(req.TorrentBytes)
		rawGID, err = a.call(ctx, "aria2.addTorrent", b64, []string{}, opts)
	} else {
		rawGID, err = a.call(ctx, "aria2.addUri", []string{req.SourceURI}, opts)
	}
	var gid string
	adopted := false // adopt at most once, so a real duplicate cannot loop
	var rpcErr *rpcError
	switch {
	case err == nil:
		if err := json.Unmarshal(rawGID, &gid); err != nil || gid == "" {
			return DownloadResult{}, errors.New("aria2 returned empty GID")
		}
	case errors.As(err, &rpcErr) && rpcErr.Code == aria2ErrDuplicateDownload:
		existing, ok := a.findGIDInDir(ctx, req.WorkDir)
		if !ok {
			return DownloadResult{}, err
		}
		gid, adopted = existing, true // resume tracking the transfer aria2 kept running
	default:
		return DownloadResult{}, err
	}

	poll := a.PollPeriod
	if poll <= 0 {
		poll = 500 * time.Millisecond
	}
	ticker := time.NewTicker(poll)
	defer ticker.Stop()

	name := req.Name
	for {
		rawStatus, err := a.call(ctx, "aria2.tellStatus", gid)
		if err != nil {
			if ctx.Err() != nil {
				_, _ = a.call(context.Background(), "aria2.forceRemove", gid)
				return DownloadResult{}, ctx.Err()
			}
			return DownloadResult{}, err
		}
		var st aria2Status
		if err := json.Unmarshal(rawStatus, &st); err != nil {
			return DownloadResult{}, err
		}
		if name == "" && st.Bittorrent != nil && st.Bittorrent.Info != nil {
			name = st.Bittorrent.Info.Name
		}

		total, _ := strconv.ParseInt(st.TotalLength, 10, 64)
		completed, _ := strconv.ParseInt(st.CompletedLength, 10, 64)
		uploaded, _ := strconv.ParseInt(st.UploadLength, 10, 64)
		downBps, _ := strconv.ParseInt(st.DownloadSpeed, 10, 64)
		upBps, _ := strconv.ParseInt(st.UploadSpeed, 10, 64)
		peers, _ := strconv.Atoi(st.Connections)
		isMetadata := st.isMetadataOnly()

		if onProgress != nil {
			state := domain.JobDownloading
			switch {
			case st.Status == "paused":
				state = domain.JobPaused
			case st.Seeder == "true":
				state = domain.JobSeeding
			}
			prog := 0.0
			if total > 0 && !isMetadata {
				prog = float64(completed) / float64(total)
			}
			snap := ProgressSnapshot{
				State:       state,
				Name:        name,
				Progress:    prog,
				DownloadBps: downBps,
				UploadBps:   upBps,
				Peers:       peers,
			}
			if !isMetadata {
				snap.TotalBytes = total
				snap.DownloadedBytes = completed
				snap.UploadedBytes = uploaded
				snap.SeedRatio = domain.ComputeSeedRatio(completed, uploaded)
			}
			onProgress(snap)
		}

		switch st.Status {
		case "complete":
			if len(st.FollowedBy) > 0 && st.FollowedBy[0] != "" {
				_, _ = a.call(ctx, "aria2.removeDownloadResult", gid)
				gid = st.FollowedBy[0]
				continue
			}
			files := st.payloadFiles()
			if len(files) == 0 {
				return DownloadResult{}, errors.New("aria2 completed with no output files")
			}
			_, _ = a.call(ctx, "aria2.removeDownloadResult", gid)
			root := downloadRoot(req.WorkDir, files)
			digest, size, err := HashPathSHA256(root)
			if err != nil {
				return DownloadResult{}, err
			}
			if name == "" {
				name = filepath.Base(root)
			}
			return DownloadResult{
				Name:            name,
				PrimaryPath:     root,
				Files:           files,
				TotalBytes:      size,
				DownloadedBytes: completed,
				UploadedBytes:   uploaded,
				SHA256:          digest,
			}, nil
		case "error":
			_, _ = a.call(ctx, "aria2.removeDownloadResult", gid)
			// For magnets aria2 accepts the add and fails the new metadata GID with
			// error 12 when the torrent is still registered from before a node restart.
			if st.ErrorCode == strconv.Itoa(aria2ErrDuplicateDownload) && !adopted {
				if existing, ok := a.findGIDInDir(ctx, req.WorkDir); ok && existing != gid {
					gid, adopted = existing, true
					continue
				}
			}
			return DownloadResult{}, fmt.Errorf("aria2 error %s: %s", st.ErrorCode, st.ErrorMessage)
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

type aria2Status struct {
	Status          string   `json:"status"`
	TotalLength     string   `json:"totalLength"`
	CompletedLength string   `json:"completedLength"`
	UploadLength    string   `json:"uploadLength"`
	DownloadSpeed   string   `json:"downloadSpeed"`
	UploadSpeed     string   `json:"uploadSpeed"`
	Connections     string   `json:"connections"`
	Seeder          string   `json:"seeder"`
	ErrorCode       string   `json:"errorCode"`
	ErrorMessage    string   `json:"errorMessage"`
	FollowedBy      []string `json:"followedBy"`
	Bittorrent      *struct {
		Info *struct {
			Name string `json:"name"`
		} `json:"info"`
	} `json:"bittorrent"`
	Files []struct {
		Path     string `json:"path"`
		Selected string `json:"selected"`
	} `json:"files"`
}

func (s aria2Status) isMetadataOnly() bool {
	for _, f := range s.Files {
		if strings.HasPrefix(f.Path, "[METADATA]") {
			return true
		}
	}
	return false
}

func (s aria2Status) payloadFiles() []string {
	out := make([]string, 0, len(s.Files))
	for _, f := range s.Files {
		if f.Path == "" || strings.HasPrefix(f.Path, "[METADATA]") || f.Selected == "false" {
			continue
		}
		out = append(out, f.Path)
	}
	return out
}

// downloadRoot returns the single file, or the top-level directory under workDir
// that holds every file of a multi-file torrent (e.g. an album folder).
func downloadRoot(workDir string, files []string) string {
	if len(files) == 1 {
		return files[0]
	}
	base := filepath.Clean(workDir)
	top := ""
	for _, f := range files {
		rel, err := filepath.Rel(base, filepath.Clean(f))
		if err != nil || strings.HasPrefix(rel, "..") {
			return base
		}
		first := strings.SplitN(filepath.ToSlash(rel), "/", 2)[0]
		if top == "" {
			top = first
		} else if top != first {
			return base
		}
	}
	return filepath.Join(base, top)
}
