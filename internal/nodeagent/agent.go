package nodeagent

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/selfstream-hub/enxame/internal/brand"
	"github.com/selfstream-hub/enxame/internal/domain"
	"github.com/selfstream-hub/enxame/internal/engine"
	"github.com/selfstream-hub/enxame/internal/transfer"
	"github.com/selfstream-hub/kit-go/pairing"
	kitsrv "github.com/selfstream-hub/kit-go/server"
)

// Config configures an enxame-node agent instance.
type Config struct {
	NodeID          string
	Name            string
	DataDir         string
	DownloadDir     string
	TempDir         string
	SuiteDataRoot   string
	MaxConcurrent   int
	Tags            []string
	ControllerToken string // plaintext token during init; persisted ONLY as SHA-256 hash
	ControllerURL   string
	HeartbeatToken  string
	HeartbeatPeriod time.Duration
	Engine          engine.Engine
	HTTPClient      *http.Client
	TransferClient  *http.Client
}

type pairedControllerState struct {
	Version             int    `json:"version"`
	ControllerTokenHash string `json:"controllerTokenHash"`
	PairedAt            string `json:"pairedAt"`
}

type runningTask struct {
	jobID    string
	cancel   context.CancelFunc
	progress domain.AgentTaskProgress
	workDir  string
}

// Agent runs local downloads and handles authenticated commands exclusively from the paired controller.
type Agent struct {
	cfg           Config
	eng           engine.Engine
	httpClient    *http.Client
	transferCli   *http.Client
	mu            sync.RWMutex
	ctrlTokenHash string
	tasks         map[string]*runningTask
	globalDownBps int64
	globalUpBps   int64
	stopCh        chan struct{}
	stopOnce      sync.Once
}

// New initializes a node agent, creating required directories and loading/saving the controller token hash (0600).
func New(cfg Config) (*Agent, error) {
	if cfg.Name == "" {
		host, _ := os.Hostname()
		if host == "" {
			host = "enxame-node"
		}
		cfg.Name = host
	}
	if cfg.DataDir == "" {
		cfg.DataDir = "./node-data"
	}
	if cfg.DownloadDir == "" {
		cfg.DownloadDir = filepath.Join(cfg.DataDir, "downloads")
	}
	if cfg.TempDir == "" {
		cfg.TempDir = filepath.Join(cfg.DataDir, "tmp")
	}
	if cfg.MaxConcurrent <= 0 {
		cfg.MaxConcurrent = 3
	}
	if cfg.HeartbeatPeriod <= 0 {
		cfg.HeartbeatPeriod = 15 * time.Second
	}
	for _, dir := range []string{cfg.DataDir, cfg.DownloadDir, cfg.TempDir} {
		if err := os.MkdirAll(dir, 0o750); err != nil {
			return nil, fmt.Errorf("mkdir %s: %w", dir, err)
		}
	}

	eng := cfg.Engine
	if eng == nil {
		eng = engine.NewNativeEngine()
	}
	httpClient := cfg.HTTPClient
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 15 * time.Second}
	}
	transferCli := cfg.TransferClient
	if transferCli == nil {
		transferCli = &http.Client{Timeout: 10 * time.Minute}
	}

	a := &Agent{
		cfg:         cfg,
		eng:         eng,
		httpClient:  httpClient,
		transferCli: transferCli,
		tasks:       make(map[string]*runningTask),
		stopCh:      make(chan struct{}),
	}

	statePath := filepath.Join(cfg.DataDir, "controller.json")
	if strings.TrimSpace(cfg.ControllerToken) != "" {
		hash := pairing.SHA256Hex(strings.TrimSpace(cfg.ControllerToken))
		a.ctrlTokenHash = hash
		if err := saveControllerState(statePath, hash); err != nil {
			return nil, err
		}
	} else if st, err := loadControllerState(statePath); err == nil && st.ControllerTokenHash != "" {
		a.ctrlTokenHash = st.ControllerTokenHash
	}

	return a, nil
}

// ControllerTokenHash returns the SHA-256 hash of the paired controller token (never plaintext).
func (a *Agent) ControllerTokenHash() string {
	a.mu.RLock()
	defer a.mu.RUnlock()
	return a.ctrlTokenHash
}

// EnsureControllerToken generates a random 64-hex controller token if none is paired yet,
// persists its SHA-256 hash in controller.json (0600), and returns the plaintext token once.
func (a *Agent) EnsureControllerToken() (string, bool, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.ctrlTokenHash != "" {
		return "", false, nil
	}
	tok, err := pairing.GenerateDeviceToken()
	if err != nil {
		return "", false, err
	}
	hash := pairing.SHA256Hex(tok)
	if err := saveControllerState(filepath.Join(a.cfg.DataDir, "controller.json"), hash); err != nil {
		return "", false, err
	}
	a.ctrlTokenHash = hash
	return tok, true, nil
}

// StartHeartbeat begins pushing periodic capacity heartbeats to the configured controller.
func (a *Agent) StartHeartbeat(ctx context.Context) {
	if strings.TrimSpace(a.cfg.ControllerURL) == "" || strings.TrimSpace(a.cfg.NodeID) == "" {
		return
	}
	go func() {
		a.SendHeartbeat(ctx)
		ticker := time.NewTicker(a.cfg.HeartbeatPeriod)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-a.stopCh:
				return
			case <-ticker.C:
				a.SendHeartbeat(ctx)
			}
		}
	}()
}

// Close stops background goroutines and cancels active downloads gracefully.
func (a *Agent) Close() {
	a.stopOnce.Do(func() {
		close(a.stopCh)
		a.mu.Lock()
		for _, t := range a.tasks {
			if t.cancel != nil {
				t.cancel()
			}
		}
		a.mu.Unlock()
	})
}

// SendHeartbeat sends a single capacity heartbeat to the controller.
func (a *Agent) SendHeartbeat(ctx context.Context) error {
	if strings.TrimSpace(a.cfg.ControllerURL) == "" || strings.TrimSpace(a.cfg.NodeID) == "" {
		return nil
	}
	capSnap := a.Capacity()
	body, err := json.Marshal(capSnap)
	if err != nil {
		return err
	}
	endpoint := strings.TrimRight(a.cfg.ControllerURL, "/") + "/v1/nodes/" + a.cfg.NodeID + "/heartbeat"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if a.cfg.HeartbeatToken != "" {
		req.Header.Set("Authorization", "Bearer "+a.cfg.HeartbeatToken)
	}
	resp, err := a.httpClient.Do(req)
	if err != nil {
		return err
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	_ = resp.Body.Close()
	if resp.StatusCode >= 300 {
		return fmt.Errorf("heartbeat HTTP %d", resp.StatusCode)
	}
	return nil
}

// Capacity collects current disk, throughput, and active-job telemetry for this node.
func (a *Agent) Capacity() domain.NodeCapacity {
	freeB, totalB, _ := DiskStats(a.cfg.DownloadDir)

	a.mu.RLock()
	active := 0
	var rxBps, txBps int64
	for _, t := range a.tasks {
		if !t.progress.State.IsTerminal() && t.progress.State != domain.JobPaused {
			active++
			rxBps += t.progress.DownloadBps
			txBps += t.progress.UploadBps
		}
	}
	a.mu.RUnlock()

	tags := a.cfg.Tags
	if tags == nil {
		tags = []string{}
	}
	return domain.NodeCapacity{
		NodeID:        a.cfg.NodeID,
		Name:          a.cfg.Name,
		Engine:        a.eng.Name(),
		FreeBytes:     freeB,
		TotalBytes:    totalB,
		ActiveJobs:    active,
		MaxConcurrent: a.cfg.MaxConcurrent,
		RxBps:         rxBps,
		TxBps:         txBps,
		Capabilities:  a.eng.Capabilities(),
		Tags:          tags,
		SuiteDataRoot: a.cfg.SuiteDataRoot,
		Version:       brand.Current.Version,
	}
}

// Handler returns the chi HTTP handler for enxame-node.
func (a *Agent) Handler() http.Handler {
	r := chi.NewRouter()

	r.Get("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":     true,
			"role":   "node-agent",
			"engine": a.eng.Name(),
		})
	})

	r.Route("/agent/v1", func(sub chi.Router) {
		sub.Use(a.requireControllerAuth)
		sub.Get("/status", a.handleStatus)
		sub.Post("/tasks", a.handleStartTask)
		sub.Get("/tasks/{jobID}", a.handleGetTask)
		sub.Post("/tasks/{jobID}/pause", a.handlePauseTask)
		sub.Post("/tasks/{jobID}/cancel", a.handleCancelTask)
		sub.Post("/limits", a.handleSetLimits)
		sub.Post("/cleanup", a.handleCleanup)
		sub.Post("/receive", a.handleReceive)
	})

	return r
}

func (a *Agent) requireControllerAuth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		a.mu.RLock()
		expectedHash := a.ctrlTokenHash
		a.mu.RUnlock()

		if expectedHash == "" {
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{
				"error":   "unpaired_agent",
				"message": "Node agent has no paired controller token configured.",
			})
			return
		}
		tok := kitsrv.ExtractBearer(r)
		if tok == "" || !pairing.ConstantTimeHexEquals(expectedHash, pairing.SHA256Hex(tok)) {
			writeJSON(w, http.StatusUnauthorized, map[string]string{
				"error":   "unauthorized",
				"message": "Valid paired controller Bearer token required.",
			})
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (a *Agent) handleStatus(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, a.Capacity())
}

func (a *Agent) handleStartTask(w http.ResponseWriter, r *http.Request) {
	var req domain.AgentTaskRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 8*1024*1024)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_json", "message": err.Error()})
		return
	}
	if strings.TrimSpace(req.JobID) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "missing_job_id", "message": "jobId is required"})
		return
	}

	var torrentBytes []byte
	if req.TorrentB64 != "" {
		b, err := base64.StdEncoding.DecodeString(req.TorrentB64)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_torrent_b64", "message": err.Error()})
			return
		}
		torrentBytes = b
	}

	workDir := filepath.Join(a.cfg.TempDir, engine.SanitizeFilename(req.JobID))
	taskCtx, cancel := context.WithCancel(context.Background())

	a.mu.Lock()
	active := 0
	for _, t := range a.tasks {
		if !t.progress.State.IsTerminal() && t.progress.State != domain.JobPaused {
			active++
		}
	}
	if active >= a.cfg.MaxConcurrent {
		a.mu.Unlock()
		cancel()
		writeJSON(w, http.StatusTooManyRequests, map[string]string{
			"error":   "node_at_capacity",
			"message": "Node reached maxConcurrent active jobs.",
		})
		return
	}

	rt := &runningTask{
		jobID:   req.JobID,
		cancel:  cancel,
		workDir: workDir,
		progress: domain.AgentTaskProgress{
			JobID: req.JobID,
			Name:  req.Name,
			State: domain.JobDownloading,
		},
	}
	a.tasks[req.JobID] = rt
	downCap := req.MaxDownBps
	if downCap <= 0 || (a.globalDownBps > 0 && a.globalDownBps < downCap) {
		downCap = a.globalDownBps
	}
	upCap := req.MaxUpBps
	if upCap <= 0 || (a.globalUpBps > 0 && a.globalUpBps < upCap) {
		upCap = a.globalUpBps
	}
	initialProg := rt.progress
	a.mu.Unlock()

	go a.executeTask(taskCtx, rt, req, torrentBytes, downCap, upCap)

	writeJSON(w, http.StatusAccepted, initialProg)
}

func (a *Agent) executeTask(ctx context.Context, rt *runningTask, req domain.AgentTaskRequest, torrentBytes []byte, maxDown, maxUp int64) {
	pushProgress := func(p domain.AgentTaskProgress) {
		a.mu.Lock()
		rt.progress = p
		a.mu.Unlock()
		a.reportProgress(req.CallbackURL, req.CallbackToken, p)
	}

	res, err := a.eng.Download(ctx, engine.DownloadRequest{
		JobID:        req.JobID,
		SourceType:   req.SourceType,
		SourceURI:    req.SourceURI,
		TorrentBytes: torrentBytes,
		Name:         req.Name,
		WorkDir:      rt.workDir,
		MaxDownBps:   maxDown,
		MaxUpBps:     maxUp,
		MaxSeedRatio: req.MaxSeedRatio,
	}, func(s engine.ProgressSnapshot) {
		pushProgress(domain.AgentTaskProgress{
			JobID:           req.JobID,
			State:           s.State,
			Name:            s.Name,
			Progress:        s.Progress,
			TotalBytes:      s.TotalBytes,
			DownloadedBytes: s.DownloadedBytes,
			UploadedBytes:   s.UploadedBytes,
			DownloadBps:     s.DownloadBps,
			UploadBps:       s.UploadBps,
			Peers:           s.Peers,
			SeedRatio:       s.SeedRatio,
		})
	})

	if err != nil {
		a.mu.RLock()
		curState := rt.progress.State
		cur := rt.progress
		a.mu.RUnlock()
		if curState == domain.JobPaused || curState == domain.JobCancelled {
			a.reportProgress(req.CallbackURL, req.CallbackToken, cur)
			return
		}
		if errors.Is(err, context.Canceled) {
			cur.State = domain.JobCancelled
		} else {
			cur.State = domain.JobFailed
			cur.ErrorMsg = err.Error()
		}
		cur.DownloadBps = 0
		cur.UploadBps = 0
		pushProgress(cur)
		return
	}

	// Transition to transferring / verifying
	transferState := domain.JobVerifying
	if req.DestType == domain.DestNode || req.DestType == domain.DestRclone || strings.TrimSpace(req.TargetNodeURL) != "" {
		transferState = domain.JobTransferring
	}
	pushProgress(domain.AgentTaskProgress{
		JobID:           req.JobID,
		State:           transferState,
		Name:            res.Name,
		Progress:        1.0,
		TotalBytes:      res.TotalBytes,
		DownloadedBytes: res.DownloadedBytes,
		UploadedBytes:   res.UploadedBytes,
		SeedRatio:       domain.ComputeSeedRatio(res.DownloadedBytes, res.UploadedBytes),
		SHA256:          res.SHA256,
	})

	delRes, err := transfer.Deliver(context.Background(), transfer.DeliverRequest{
		SourcePath:      res.PrimaryPath,
		Filename:        res.Name,
		ExpectedSHA256:  res.SHA256,
		DestType:        req.DestType,
		DestTarget:      req.DestTarget,
		DestSubpath:     req.DestSubpath,
		SuiteApp:        req.SuiteApp,
		LocalRoot:       a.cfg.DownloadDir,
		SuiteDataRoot:   a.cfg.SuiteDataRoot,
		TargetNodeURL:   req.TargetNodeURL,
		TargetNodeToken: req.TargetNodeToken,
		HTTPClient:      a.transferCli,
	})
	if err != nil {
		pushProgress(domain.AgentTaskProgress{
			JobID:           req.JobID,
			State:           domain.JobFailed,
			Name:            res.Name,
			Progress:        1.0,
			TotalBytes:      res.TotalBytes,
			DownloadedBytes: res.DownloadedBytes,
			ErrorMsg:        err.Error(),
		})
		return
	}

	// Clean up per-job temp working directory after verified delivery.
	_ = os.RemoveAll(rt.workDir)

	pushProgress(domain.AgentTaskProgress{
		JobID:           req.JobID,
		State:           domain.JobCompleted,
		Name:            res.Name,
		Progress:        1.0,
		TotalBytes:      delRes.Bytes,
		DownloadedBytes: res.DownloadedBytes,
		UploadedBytes:   res.UploadedBytes,
		SeedRatio:       domain.ComputeSeedRatio(res.DownloadedBytes, res.UploadedBytes),
		SHA256:          delRes.SHA256,
		FinalPath:       delRes.FinalPath,
	})
}

func (a *Agent) reportProgress(callbackURL, callbackToken string, p domain.AgentTaskProgress) {
	if strings.TrimSpace(callbackURL) == "" {
		return
	}
	b, err := json.Marshal(p)
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, callbackURL, bytes.NewReader(b))
	if err != nil {
		return
	}
	req.Header.Set("Content-Type", "application/json")
	if callbackToken != "" {
		req.Header.Set("Authorization", "Bearer "+callbackToken)
	}
	resp, err := a.httpClient.Do(req)
	if err != nil {
		return
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 2048))
	_ = resp.Body.Close()
}

func (a *Agent) handleGetTask(w http.ResponseWriter, r *http.Request) {
	jobID := chi.URLParam(r, "jobID")
	a.mu.RLock()
	rt, ok := a.tasks[jobID]
	if !ok {
		a.mu.RUnlock()
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not_found"})
		return
	}
	prog := rt.progress
	a.mu.RUnlock()
	writeJSON(w, http.StatusOK, prog)
}

func (a *Agent) handlePauseTask(w http.ResponseWriter, r *http.Request) {
	jobID := chi.URLParam(r, "jobID")
	a.mu.Lock()
	rt, ok := a.tasks[jobID]
	if !ok {
		a.mu.Unlock()
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not_found"})
		return
	}
	rt.progress.State = domain.JobPaused
	rt.progress.DownloadBps = 0
	rt.progress.UploadBps = 0
	cancel := rt.cancel
	prog := rt.progress
	a.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	writeJSON(w, http.StatusOK, prog)
}

func (a *Agent) handleCancelTask(w http.ResponseWriter, r *http.Request) {
	jobID := chi.URLParam(r, "jobID")
	a.mu.Lock()
	rt, ok := a.tasks[jobID]
	if !ok {
		a.mu.Unlock()
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not_found"})
		return
	}
	rt.progress.State = domain.JobCancelled
	rt.progress.DownloadBps = 0
	rt.progress.UploadBps = 0
	cancel := rt.cancel
	workDir := rt.workDir
	prog := rt.progress
	a.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	if workDir != "" {
		_ = os.RemoveAll(workDir)
	}
	writeJSON(w, http.StatusOK, prog)
}

func (a *Agent) handleSetLimits(w http.ResponseWriter, r *http.Request) {
	var body struct {
		MaxDownBps int64 `json:"maxDownBps"`
		MaxUpBps   int64 `json:"maxUpBps"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_json"})
		return
	}
	a.mu.Lock()
	a.globalDownBps = body.MaxDownBps
	a.globalUpBps = body.MaxUpBps
	a.mu.Unlock()

	if a2, ok := a.eng.(*engine.Aria2Engine); ok {
		_ = a2.SetGlobalLimits(r.Context(), body.MaxDownBps, body.MaxUpBps)
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "maxDownBps": body.MaxDownBps, "maxUpBps": body.MaxUpBps})
}

func (a *Agent) handleCleanup(w http.ResponseWriter, r *http.Request) {
	var body struct {
		MaxAgeHours int `json:"maxAgeHours"`
	}
	_ = json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&body)
	if body.MaxAgeHours <= 0 {
		body.MaxAgeHours = 24
	}
	removed, err := engine.CleanupTempFiles(a.cfg.TempDir, time.Duration(body.MaxAgeHours)*time.Hour, time.Now())
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "removed": removed})
}

func (a *Agent) handleReceive(w http.ResponseWriter, r *http.Request) {
	destType := domain.DestinationType(strings.TrimSpace(r.Header.Get("X-Enxame-Dest-Type")))
	if destType == "" || destType == domain.DestNode {
		destType = domain.DestLocal
	}
	res, err := transfer.ReceiveStream(r.Body, transfer.ReceiveConfig{
		LocalRoot:     a.cfg.DownloadDir,
		SuiteDataRoot: a.cfg.SuiteDataRoot,
		DestType:      destType,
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
		writeJSON(w, status, map[string]string{"error": "receive_failed", "message": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func saveControllerState(path, hash string) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	payload, err := json.MarshalIndent(pairedControllerState{
		Version:             1,
		ControllerTokenHash: hash,
		PairedAt:            time.Now().UTC().Format(time.RFC3339),
	}, "", "  ")
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, append(payload, '\n'), 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return os.Chmod(path, 0o600)
}

func loadControllerState(path string) (pairedControllerState, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return pairedControllerState{}, err
	}
	var st pairedControllerState
	if err := json.Unmarshal(b, &st); err != nil {
		return pairedControllerState{}, err
	}
	return st, nil
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
