package controller

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/selfstream-hub/enxame/internal/brand"
	"github.com/selfstream-hub/enxame/internal/domain"
	"github.com/selfstream-hub/enxame/internal/store"
	"github.com/selfstream-hub/enxame/internal/webui"
	"github.com/selfstream-hub/kit-go/discovery"
	kitsrv "github.com/selfstream-hub/kit-go/server"
)

func init() {
	// Register our provisional slug dynamically so kit-go/discovery validates our manifest
	// without modifying packages/kit-go in the root workspace.
	if _, exists := discovery.DefaultSchemes[brand.Current.Slug]; !exists {
		discovery.DefaultSchemes[brand.Current.Slug] = brand.Current.PairingScheme()
		discovery.AppIDs = append(discovery.AppIDs, brand.Current.Slug)
	}
}

// BuildManifest constructs the canonical /.well-known/suite-service.json payload.
func BuildManifest() (discovery.ServiceManifest, error) {
	return discovery.BuildServiceManifest(discovery.BuildManifestInput{
		App:         brand.Current.Slug,
		DisplayName: brand.Current.DisplayName,
		Version:     brand.Current.Version,
		Scheme:      brand.Current.PairingScheme(),
		ClaimPath:   discovery.DefaultClaimPath,
		Capabilities: []string{
			"torrent",
			"magnet",
			"http-downloads",
			"mesh-delegation",
			"fanout",
			"suite-inbox",
			"sse-progress",
		},
		HealthPath: discovery.DefaultHealthPath,
		License:    brand.Current.License,
		Links: &discovery.ServiceLinks{
			Repository: brand.Current.Repository,
		},
	})
}

// Handler builds the unified HTTP handler combining kit-go (manifest, healthz, Pairing v2),
// the Enxame REST + SSE API, and the embedded React/Vite PWA.
func (c *Controller) Handler() (http.Handler, error) {
	manifest, err := BuildManifest()
	if err != nil {
		return nil, err
	}

	apiRouter := c.buildAPIRouter()

	suiteHandler, err := kitsrv.NewHandler(kitsrv.Options{
		Manifest:   manifest,
		Pairing:    c.pairing,
		ServerName: c.cfg.ServerName,
		QR: &kitsrv.QRConfig{
			Scheme: brand.Current.Scheme,
			Name:   c.cfg.ServerName,
			URLs: func() []string {
				info := DetectMeshInfo(context.Background(), c.discClient, c.cfg.PublicURL, c.cfg.TailscalePort)
				return info.PublicURLs
			},
		},
		HealthCheck: func(_ context.Context) bool {
			_, err := c.store.GetSettings()
			return err == nil
		},
		Now:  c.now,
		Next: apiRouter,
	})
	if err != nil {
		return nil, err
	}
	return suiteHandler, nil
}

func (c *Controller) buildAPIRouter() http.Handler {
	r := chi.NewRouter()

	// Public app branding metadata (contains no secrets).
	r.Get("/v1/brand", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"brand":    brand.Current,
			"demoMode": c.cfg.DemoMode,
		})
	})

	// Node-to-controller callbacks authenticated by per-node token (never user Bearer).
	r.Post("/v1/nodes/{nodeID}/heartbeat", c.handleNodeHeartbeat)
	r.Post("/v1/jobs/{jobID}/progress", c.handleJobProgress)

	// Authenticated user/admin API routes (paired device Bearer token OR direct loopback).
	r.Group(func(auth chi.Router) {
		auth.Use(c.requireUserOrLoopback)

		auth.Get("/v1/mesh/info", c.handleMeshInfo)

		// Nodes
		auth.Get("/v1/nodes", c.handleListNodes)
		auth.Post("/v1/nodes", c.handleRegisterNode)
		auth.Post("/v1/nodes/{nodeID}/refresh", c.handleRefreshNode)
		auth.Delete("/v1/nodes/{nodeID}", c.handleDeleteNode)

		// Jobs & Queue
		auth.Get("/v1/jobs", c.handleListJobs)
		auth.Post("/v1/jobs/inspect", c.handleInspectJob)
		auth.Post("/v1/jobs", c.handleCreateJob)
		auth.Get("/v1/jobs/{jobID}", c.handleGetJob)
		auth.Patch("/v1/jobs/{jobID}", c.handlePatchJob)
		auth.Post("/v1/jobs/{jobID}/pause", c.handlePauseJob)
		auth.Post("/v1/jobs/{jobID}/resume", c.handleResumeJob)
		auth.Post("/v1/jobs/{jobID}/cancel", c.handleCancelJob)
		auth.Delete("/v1/jobs/{jobID}", c.handleDeleteJob)

		// Rules
		auth.Get("/v1/rules", c.handleListRules)
		auth.Post("/v1/rules", c.handleCreateRule)
		auth.Put("/v1/rules/{ruleID}", c.handleUpdateRule)
		auth.Delete("/v1/rules/{ruleID}", c.handleDeleteRule)

		// Settings & Maintenance
		auth.Get("/v1/settings", c.handleGetSettings)
		auth.Put("/v1/settings", c.handleUpdateSettings)
		auth.Post("/v1/maintenance/cleanup", c.handleCleanup)

		// Real-time SSE progress stream
		auth.Get("/v1/events/stream", c.handleSSEStream)
	})

	// Embedded Web PWA (SPA fallback)
	distFS, err := webui.DistFS()
	if err == nil {
		r.NotFound(spaHandler(distFS))
	}

	return r
}

func (c *Controller) requireUserOrLoopback(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Accept Bearer token in Authorization header (or ?token= for EventSource SSE).
		bearer := kitsrv.ExtractBearer(r)
		if bearer == "" && r.URL.Path == "/v1/events/stream" {
			bearer = strings.TrimSpace(r.URL.Query().Get("token"))
		}
		if bearer != "" {
			if dev := c.pairing.AuthenticateToken(bearer); dev != nil {
				next.ServeHTTP(w, r)
				return
			}
			writeJSON(w, http.StatusUnauthorized, map[string]string{
				"error":   "unauthorized",
				"message": "Invalid or revoked device token.",
			})
			return
		}
		if kitsrv.IsLoopbackAddr(r.RemoteAddr) && strings.TrimSpace(r.Header.Get("X-Forwarded-For")) == "" {
			next.ServeHTTP(w, r)
			return
		}
		writeJSON(w, http.StatusUnauthorized, map[string]string{
			"error":   "unauthorized",
			"message": "Bearer device token required.",
		})
	})
}

func (c *Controller) handleMeshInfo(w http.ResponseWriter, r *http.Request) {
	info := DetectMeshInfo(r.Context(), c.discClient, c.cfg.PublicURL, c.cfg.TailscalePort)
	writeJSON(w, http.StatusOK, info)
}

func (c *Controller) handleListNodes(w http.ResponseWriter, _ *http.Request) {
	nodes, err := c.store.ListNodes()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"nodes": nodes})
}

func (c *Controller) handleRegisterNode(w http.ResponseWriter, r *http.Request) {
	var req RegisterNodeRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_json", "message": err.Error()})
		return
	}
	res, err := c.RegisterNode(r.Context(), req)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "register_failed", "message": err.Error()})
		return
	}
	writeJSON(w, http.StatusCreated, res)
}

func (c *Controller) handleRefreshNode(w http.ResponseWriter, r *http.Request) {
	nodeID := chi.URLParam(r, "nodeID")
	node, err := c.RefreshNode(r.Context(), nodeID)
	if err != nil {
		status := http.StatusBadGateway
		if errors.Is(err, store.ErrNotFound) {
			status = http.StatusNotFound
		}
		writeJSON(w, status, map[string]string{"error": "refresh_failed", "message": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"node": node})
}

func (c *Controller) handleDeleteNode(w http.ResponseWriter, r *http.Request) {
	nodeID := chi.URLParam(r, "nodeID")
	ok, err := c.store.DeleteNode(nodeID)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not_found"})
		return
	}
	c.broadcast("node.deleted", map[string]string{"id": nodeID})
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (c *Controller) handleNodeHeartbeat(w http.ResponseWriter, r *http.Request) {
	nodeID := chi.URLParam(r, "nodeID")
	var capSnap domain.NodeCapacity
	if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&capSnap); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_json"})
		return
	}
	node, err := c.HandleNodeHeartbeat(nodeID, kitsrv.ExtractBearer(r), capSnap)
	if err != nil {
		status := http.StatusUnauthorized
		if errors.Is(err, store.ErrNotFound) {
			status = http.StatusNotFound
		}
		writeJSON(w, status, map[string]string{"error": "heartbeat_rejected", "message": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"node": node})
}

func (c *Controller) handleListJobs(w http.ResponseWriter, r *http.Request) {
	state := strings.TrimSpace(r.URL.Query().Get("state"))
	jobs, err := c.store.ListJobs(state, 200)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"jobs": jobs})
}

func (c *Controller) handleInspectJob(w http.ResponseWriter, r *http.Request) {
	var req CreateJobRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 8*1024*1024)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_json", "message": err.Error()})
		return
	}
	ins, err := c.InspectJob(req)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "inspect_failed", "message": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, ins)
}

func (c *Controller) handleCreateJob(w http.ResponseWriter, r *http.Request) {
	var req CreateJobRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 8*1024*1024)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_json", "message": err.Error()})
		return
	}
	job, children, err := c.CreateJob(r.Context(), req)
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, domain.ErrNoEligibleNode) || errors.Is(err, domain.ErrTargetNodeOffline) {
			status = http.StatusServiceUnavailable
		}
		writeJSON(w, status, map[string]string{"error": "create_job_failed", "message": err.Error()})
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{
		"job":      job,
		"children": children,
	})
}

func (c *Controller) handleGetJob(w http.ResponseWriter, r *http.Request) {
	jobID := chi.URLParam(r, "jobID")
	job, err := c.store.GetJob(jobID)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "not_found"})
			return
		}
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	events, _ := c.store.ListJobEvents(jobID, 50)
	children, _ := c.store.ListChildJobs(jobID)
	writeJSON(w, http.StatusOK, map[string]any{
		"job":      job,
		"events":   events,
		"children": children,
	})
}

func (c *Controller) handlePauseJob(w http.ResponseWriter, r *http.Request) {
	job, err := c.PauseJob(r.Context(), chi.URLParam(r, "jobID"))
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, store.ErrNotFound) {
			status = http.StatusNotFound
		}
		writeJSON(w, status, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"job": job})
}

func (c *Controller) handleResumeJob(w http.ResponseWriter, r *http.Request) {
	job, err := c.ResumeJob(r.Context(), chi.URLParam(r, "jobID"))
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, store.ErrNotFound) {
			status = http.StatusNotFound
		}
		writeJSON(w, status, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"job": job})
}

func (c *Controller) handleCancelJob(w http.ResponseWriter, r *http.Request) {
	job, err := c.CancelJob(r.Context(), chi.URLParam(r, "jobID"))
	if err != nil {
		status := http.StatusBadRequest
		if errors.Is(err, store.ErrNotFound) {
			status = http.StatusNotFound
		}
		writeJSON(w, status, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"job": job})
}

// handlePatchJob edits priority, name, category and per-job limits.
// Response: {"job": <Job>} (same shape as pause/resume/cancel).
func (c *Controller) handlePatchJob(w http.ResponseWriter, r *http.Request) {
	var req UpdateJobRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"error":   "invalid_json",
			"message": "Corpo da requisição inválido: envie um objeto JSON.",
		})
		return
	}
	job, err := c.UpdateJob(r.Context(), chi.URLParam(r, "jobID"), req)
	if err != nil {
		var verr *ValidationError
		switch {
		case errors.Is(err, store.ErrNotFound):
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "not_found", "message": "Download não encontrado."})
		case errors.As(err, &verr):
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_input", "message": verr.Msg})
		default:
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		}
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"job": job})
}

func (c *Controller) handleDeleteJob(w http.ResponseWriter, r *http.Request) {
	jobID := chi.URLParam(r, "jobID")
	ok, err := c.DeleteJob(jobID)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not_found"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (c *Controller) handleJobProgress(w http.ResponseWriter, r *http.Request) {
	jobID := chi.URLParam(r, "jobID")
	var p domain.AgentTaskProgress
	if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&p); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_json"})
		return
	}
	job, err := c.HandleAgentProgress(jobID, kitsrv.ExtractBearer(r), p)
	if err != nil {
		status := http.StatusUnauthorized
		if errors.Is(err, store.ErrNotFound) {
			status = http.StatusNotFound
		}
		writeJSON(w, status, map[string]string{"error": "progress_rejected", "message": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"job": job})
}

func (c *Controller) handleListRules(w http.ResponseWriter, _ *http.Request) {
	rules, err := c.store.ListRules()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"rules": rules})
}

func (c *Controller) handleCreateRule(w http.ResponseWriter, r *http.Request) {
	var rule domain.Rule
	if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&rule); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_json"})
		return
	}
	if strings.TrimSpace(rule.Name) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "rule name is required"})
		return
	}
	if rule.ID == "" {
		rule.ID = randomID("rule")
	}
	if rule.DestType == "" {
		rule.DestType = domain.DestLocal
	}
	if rule.Priority == 0 {
		rule.Priority = 100
	}
	rule.CreatedAt = c.now().UTC()
	if err := c.store.UpsertRule(rule); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"rule": rule})
}

func (c *Controller) handleUpdateRule(w http.ResponseWriter, r *http.Request) {
	var rule domain.Rule
	if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&rule); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_json"})
		return
	}
	rule.ID = chi.URLParam(r, "ruleID")
	if err := c.store.UpsertRule(rule); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"rule": rule})
}

func (c *Controller) handleDeleteRule(w http.ResponseWriter, r *http.Request) {
	ok, err := c.store.DeleteRule(chi.URLParam(r, "ruleID"))
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	if !ok {
		writeJSON(w, http.StatusNotFound, map[string]string{"error": "not_found"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func (c *Controller) handleGetSettings(w http.ResponseWriter, _ *http.Request) {
	cfg, err := c.store.GetSettings()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, cfg)
}

func (c *Controller) handleUpdateSettings(w http.ResponseWriter, r *http.Request) {
	var cfg domain.BandwidthSettings
	if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&cfg); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_json"})
		return
	}
	saved, err := c.UpdateSettings(r.Context(), cfg)
	if err != nil {
		var verr *ValidationError
		if errors.As(err, &verr) {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid_input", "message": verr.Msg})
			return
		}
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, saved)
}

func (c *Controller) handleCleanup(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, c.TriggerCleanup(r.Context()))
}

func (c *Controller) handleSSEStream(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "streaming_unsupported"})
		return
	}

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")

	ch, unsub := c.SubscribeSSE()
	defer unsub()

	// Emit initial snapshot event
	nodes, _ := c.store.ListNodes()
	jobs, _ := c.store.ListJobs("", 200)
	initBytes, _ := json.Marshal(map[string]any{"nodes": nodes, "jobs": jobs})
	_, _ = fmt.Fprintf(w, "event: snapshot\ndata: %s\n\n", initBytes)
	flusher.Flush()

	keepalive := time.NewTicker(20 * time.Second)
	defer keepalive.Stop()

	for {
		select {
		case <-r.Context().Done():
			return
		case <-c.stopCh:
			return
		case ev := <-ch:
			b, err := json.Marshal(ev)
			if err != nil {
				continue
			}
			_, _ = fmt.Fprintf(w, "event: %s\ndata: %s\n\n", ev.Type, b)
			flusher.Flush()
		case <-keepalive.C:
			_, _ = fmt.Fprint(w, ": ping\n\n")
			flusher.Flush()
		}
	}
}

func spaHandler(dist fs.FS) http.HandlerFunc {
	fileServer := http.FileServer(http.FS(dist))
	return func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/v1/") || strings.HasPrefix(r.URL.Path, "/.well-known/") {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "not_found"})
			return
		}
		clean := strings.TrimPrefix(r.URL.Path, "/")
		if clean == "" {
			clean = "index.html"
		}
		if _, err := fs.Stat(dist, clean); err == nil {
			fileServer.ServeHTTP(w, r)
			return
		}
		// SPA fallback to index.html
		indexBytes, err := fs.ReadFile(dist, "index.html")
		if err != nil {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(indexBytes)
	}
}

// IsDemoMode reports whether DEMO_MODE=1 / true is set in the environment.
func IsDemoMode() bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv("DEMO_MODE")))
	return v == "1" || v == "true" || v == "yes"
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
