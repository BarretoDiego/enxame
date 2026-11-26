package controller

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"strings"
	"time"

	"github.com/selfstream-hub/enxame/internal/domain"
	"github.com/selfstream-hub/enxame/internal/store"
)

// Queue management (qBittorrent/JDownloader style).
//
// A job occupies a slot while it is dispatching, downloading, transferring or
// verifying (domain.JobState.IsActive). Seeding does not count. Fan-out parents
// never count: only the leaf jobs that actually execute on a node do.
//
// When BandwidthSettings.MaxActiveJobs > 0 and every slot is taken, new and
// resumed jobs stay in `queued`. pumpQueue dispatches queued jobs ordered by
// priority DESC, createdAt ASC while slots are free. Jobs requeued by node
// backpressure (HTTP 429) or by orphan reconciliation are also dispatched by
// pumpQueue, even with MaxActiveJobs = 0.
//
// Concurrency: queueMu serializes every "is there a free slot? then dispatch"
// decision so a slot is never double-filled. pumpQueue never blocks: when the
// lock is held it records a pending request that the current holder drains
// before releasing it (see unlockQueue). This lets code running under the lock
// (dispatch failures -> failJob -> pumpQueue) request a pump without deadlock.

const (
	// maxPumpPasses bounds how many pending pump requests a single lock holder
	// drains; anything left is picked up by the next background tick.
	maxPumpPasses = 8
	// heartbeatReconcileGrace is the minimum job age checked when a heartbeat
	// reports fewer tasks than the controller expects on that node.
	heartbeatReconcileGrace = 15 * time.Second
	// minStaleJobAfter is the floor for Config.StaleJobAfter defaults.
	minStaleJobAfter = 2 * time.Minute
)

// ValidationError is returned for invalid user input; HTTP handlers map it to 400.
type ValidationError struct{ Msg string }

func (e *ValidationError) Error() string { return e.Msg }

func invalid(format string, args ...any) error {
	return &ValidationError{Msg: fmt.Sprintf(format, args...)}
}

// lockQueue acquires the queue lock. Always release it with unlockQueue.
func (c *Controller) lockQueue() { c.queueMu.Lock() }

// unlockQueue drains pending pump requests, then releases the queue lock.
func (c *Controller) unlockQueue() {
	for {
		for pass := 0; pass < maxPumpPasses && c.pumpPending.Swap(false); pass++ {
			c.pumpLocked(context.Background())
		}
		c.queueMu.Unlock()
		// A request may have arrived after the drain but before Unlock; whoever
		// wins TryLock (us or another goroutine) drains it.
		if !c.pumpPending.Load() || !c.queueMu.TryLock() {
			return
		}
	}
}

// pumpQueue dispatches queued jobs while slots are free. Safe to call from any
// goroutine, including code already running under the queue lock.
func (c *Controller) pumpQueue() {
	c.pumpPending.Store(true)
	if !c.queueMu.TryLock() {
		return // current holder drains the pending request in unlockQueue
	}
	c.unlockQueue()
}

// PumpQueue exposes pumpQueue for the server binary and tests.
func (c *Controller) PumpQueue() { c.pumpQueue() }

// freeSlotsLocked returns how many jobs may start now (math.MaxInt = unlimited).
func (c *Controller) freeSlotsLocked(settings domain.BandwidthSettings) (int, error) {
	if settings.MaxActiveJobs <= 0 {
		return math.MaxInt, nil
	}
	active, err := c.store.CountJobsByStates(domain.ActiveJobStates(), true)
	if err != nil {
		return 0, err
	}
	if free := settings.MaxActiveJobs - active; free > 0 {
		return free, nil
	}
	return 0, nil
}

func queuedLimitMessage(limit int) string {
	if limit == 1 {
		return "Na fila: limite de 1 download simultâneo"
	}
	return fmt.Sprintf("Na fila: limite de %d downloads simultâneos", limit)
}

// pumpLocked performs one dispatch pass. Caller must hold queueMu.
func (c *Controller) pumpLocked(ctx context.Context) {
	settings, err := c.store.GetSettings()
	if err != nil {
		return
	}
	free, err := c.freeSlotsLocked(settings)
	if err != nil || free == 0 {
		return
	}
	queued, err := c.store.ListJobsByStates([]domain.JobState{domain.JobQueued}, true)
	if err != nil || len(queued) == 0 {
		return
	}
	nodes, err := c.store.ListNodes()
	if err != nil {
		return
	}
	for i := range queued {
		if free == 0 {
			return
		}
		job := queued[i]
		execNode, ok := pickNodeForQueued(job, nodes, settings)
		if !ok {
			continue // no eligible node right now; stays queued for the next pump
		}
		job.ErrorMsg = ""
		job.AssignedNodeID = execNode.ID
		job.State = domain.JobDispatching
		if err := c.store.UpdateJob(job); err != nil {
			continue
		}
		_ = c.store.AddJobEvent(job.ID, domain.JobDispatching, fmt.Sprintf("Vaga liberada; despachado para nó %s", execNode.Name))
		c.broadcast("job.updated", job)
		if job.ParentJobID != "" {
			c.rollupParentJob(job.ParentJobID)
		}
		switch c.dispatchToNode(ctx, &job, execNode, nodes) {
		case dispatchStarted:
			free--
			bumpNodeLoad(nodes, execNode.ID)
		case dispatchBusy:
			markNodeFull(nodes, execNode.ID)
		}
	}
}

// pickNodeForQueued chooses where a queued job runs. Jobs bound to a node
// (manual placement, fan-out children) only run there; others prefer the node
// that already holds their partial files, then the freest eligible node.
func pickNodeForQueued(job domain.Job, nodes []domain.Node, settings domain.BandwidthSettings) (domain.Node, bool) {
	bound := job.ParentJobID != "" || job.PlacementMode == domain.PlacementManual
	if bound {
		target := job.TargetNodeID
		if target == "" {
			target = job.AssignedNodeID
		}
		for _, n := range nodes {
			if n.ID == target {
				return n, nodeAcceptsWork(n)
			}
		}
		return domain.Node{}, false
	}

	req := domain.PlacementRequest{
		Mode:           domain.PlacementFreest,
		EstimatedBytes: job.EstimatedBytes,
		SafetyMarginB:  settings.DiskSafetyMarginB,
		RequiredTag:    job.RequiredTag,
	}
	candidates := nodes
	if job.PlacementMode == domain.PlacementFanout && len(job.TargetNodeIDs) > 0 {
		wanted := make(map[string]struct{}, len(job.TargetNodeIDs))
		for _, id := range job.TargetNodeIDs {
			wanted[strings.TrimSpace(id)] = struct{}{}
		}
		candidates = make([]domain.Node, 0, len(nodes))
		for _, n := range nodes {
			if _, ok := wanted[n.ID]; ok {
				candidates = append(candidates, n)
			}
		}
	}
	ranked := domain.RankNodes(req, candidates)
	if len(ranked) == 0 {
		return domain.Node{}, false
	}
	if job.AssignedNodeID != "" {
		for _, r := range ranked {
			if r.Node.ID == job.AssignedNodeID {
				return r.Node, true
			}
		}
	}
	return ranked[0].Node, true
}

func nodeMaxConcurrent(n domain.Node) int {
	if n.MaxConcurrent > 0 {
		return n.MaxConcurrent
	}
	return 3
}

func nodeAcceptsWork(n domain.Node) bool {
	return n.Status == domain.NodeOnline && n.ActiveJobs < nodeMaxConcurrent(n)
}

func bumpNodeLoad(nodes []domain.Node, id string) {
	for i := range nodes {
		if nodes[i].ID == id {
			nodes[i].ActiveJobs++
		}
	}
}

func markNodeFull(nodes []domain.Node, id string) {
	for i := range nodes {
		if nodes[i].ID == id && nodes[i].ActiveJobs < nodeMaxConcurrent(nodes[i]) {
			nodes[i].ActiveJobs = nodeMaxConcurrent(nodes[i])
		}
	}
}

// requeueBusy handles HTTP 429 node_at_capacity: the job goes back to the queue
// and the node is marked full until its next heartbeat/status refresh reports
// real capacity, so pumpQueue does not hammer it.
func (c *Controller) requeueBusy(job *domain.Job, execNode domain.Node) {
	job.State = domain.JobQueued
	job.ErrorMsg = ""
	job.DownloadBps = 0
	job.UploadBps = 0
	_ = c.store.UpdateJob(*job)
	_ = c.store.AddJobEvent(job.ID, domain.JobQueued, fmt.Sprintf("Nó %s ocupado; aguardando vaga", execNode.Name))
	c.broadcast("job.updated", *job)
	if fresh, err := c.store.GetNode(execNode.ID); err == nil {
		if fresh.ActiveJobs < nodeMaxConcurrent(fresh) {
			fresh.ActiveJobs = nodeMaxConcurrent(fresh)
			_ = c.store.UpsertNode(fresh)
			c.broadcast("node.updated", fresh)
		}
	}
	if job.ParentJobID != "" {
		c.rollupParentJob(job.ParentJobID)
	}
}

// UpdateJobRequest is the PATCH /v1/jobs/{jobID} payload. Absent (nil) fields are left untouched.
type UpdateJobRequest struct {
	Priority     *int     `json:"priority,omitempty"`
	Name         *string  `json:"name,omitempty"`
	Category     *string  `json:"category,omitempty"`
	MaxDownBps   *int64   `json:"maxDownBps,omitempty"`
	MaxUpBps     *int64   `json:"maxUpBps,omitempty"`
	MaxSeedRatio *float64 `json:"maxSeedRatio,omitempty"`
}

// UpdateJob edits a job's priority, name, category and per-job limits.
//
// Priority reorders the queue immediately (fan-out parents propagate it to
// their children). Name and per-job limits are persisted and take effect on the
// next dispatch (resume/requeue): the agent only exposes global limits
// (/agent/v1/limits), so a running task keeps the limits it started with.
func (c *Controller) UpdateJob(_ context.Context, jobID string, req UpdateJobRequest) (domain.Job, error) {
	var name string
	if req.Name != nil {
		name = strings.TrimSpace(*req.Name)
		if name == "" {
			return domain.Job{}, invalid("O nome do download não pode ficar vazio.")
		}
	}
	if req.MaxDownBps != nil && *req.MaxDownBps < 0 {
		return domain.Job{}, invalid("O limite de download (maxDownBps) não pode ser negativo.")
	}
	if req.MaxUpBps != nil && *req.MaxUpBps < 0 {
		return domain.Job{}, invalid("O limite de upload (maxUpBps) não pode ser negativo.")
	}
	if req.MaxSeedRatio != nil && (math.IsNaN(*req.MaxSeedRatio) || math.IsInf(*req.MaxSeedRatio, 0) || *req.MaxSeedRatio < 0) {
		return domain.Job{}, invalid("A razão máxima de seed (maxSeedRatio) deve ser um número maior ou igual a zero.")
	}

	c.lockQueue()
	defer c.unlockQueue()

	job, err := c.store.GetJob(jobID)
	if err != nil {
		return domain.Job{}, err
	}

	var events []string
	priorityChanged := false
	if req.Priority != nil {
		if p := domain.ClampPriority(*req.Priority); p != job.Priority {
			job.Priority = p
			priorityChanged = true
			events = append(events, "Prioridade alterada para "+domain.PriorityLabel(p))
		}
	}
	if req.Name != nil && name != job.Name {
		job.Name = name
		events = append(events, fmt.Sprintf("Nome alterado para %q", name))
	}
	if req.Category != nil {
		if cat := strings.TrimSpace(*req.Category); cat != job.Category {
			job.Category = cat
			if cat == "" {
				events = append(events, "Categoria removida")
			} else {
				events = append(events, fmt.Sprintf("Categoria alterada para %q", cat))
			}
		}
	}
	limitsChanged := false
	if req.MaxDownBps != nil && *req.MaxDownBps != job.MaxDownBps {
		job.MaxDownBps = *req.MaxDownBps
		limitsChanged = true
	}
	if req.MaxUpBps != nil && *req.MaxUpBps != job.MaxUpBps {
		job.MaxUpBps = *req.MaxUpBps
		limitsChanged = true
	}
	if limitsChanged {
		msg := "Limites de banda do download atualizados"
		if job.State.IsActive() || job.State == domain.JobSeeding {
			msg += " (valem a partir do próximo despacho)"
		}
		events = append(events, msg)
	}
	if req.MaxSeedRatio != nil && *req.MaxSeedRatio != job.MaxSeedRatio {
		job.MaxSeedRatio = *req.MaxSeedRatio
		events = append(events, fmt.Sprintf("Razão máxima de seed alterada para %.2f", job.MaxSeedRatio))
	}

	if len(events) == 0 {
		return job, nil
	}
	if err := c.store.UpdateJob(job); err != nil {
		return domain.Job{}, err
	}
	for _, msg := range events {
		_ = c.store.AddJobEvent(job.ID, job.State, msg)
	}
	c.broadcast("job.updated", job)

	// Fan-out parents propagate queue ordering and limits to unfinished children.
	if priorityChanged || limitsChanged || req.MaxSeedRatio != nil {
		if children, err := c.store.ListChildJobs(job.ID); err == nil {
			for _, ch := range children {
				if ch.State.IsTerminal() {
					continue
				}
				ch.Priority = job.Priority
				ch.MaxDownBps = job.MaxDownBps
				ch.MaxUpBps = job.MaxUpBps
				ch.MaxSeedRatio = job.MaxSeedRatio
				if err := c.store.UpdateJob(ch); err == nil {
					c.broadcast("job.updated", ch)
				}
			}
		}
	}
	if priorityChanged {
		c.pumpPending.Store(true) // drained by the deferred unlockQueue
	}
	return job, nil
}

// DeleteJob removes a job record and frees its queue slot.
func (c *Controller) DeleteJob(jobID string) (bool, error) {
	ok, err := c.store.DeleteJob(jobID)
	if err != nil || !ok {
		return ok, err
	}
	c.broadcast("job.deleted", map[string]string{"id": jobID})
	c.pumpQueue()
	return true, nil
}

// ReconcileStaleJobs finds active jobs that have not been updated for
// Config.StaleJobAfter and asks their agent about them. A node that forgot the
// task (agent restart -> 404) or that stayed offline past the threshold gets
// the job requeued; pumpQueue then re-dispatches it, resuming from partial files
// when the job lands on the same node.
func (c *Controller) ReconcileStaleJobs(ctx context.Context) {
	c.reconcile(ctx, "", c.cfg.StaleJobAfter)
}

func (c *Controller) reconcile(ctx context.Context, onlyNodeID string, minAge time.Duration) {
	if !c.reconciling.CompareAndSwap(false, true) {
		return
	}
	defer c.reconciling.Store(false)

	jobs, err := c.store.ListJobsByStates(domain.ActiveJobStates(), true)
	if err != nil {
		return
	}
	now := c.now().UTC()
	requeued := false
	for _, job := range jobs {
		if onlyNodeID != "" && job.AssignedNodeID != onlyNodeID {
			continue
		}
		if now.Sub(job.UpdatedAt) < minAge {
			continue
		}
		node, err := c.store.GetNode(job.AssignedNodeID)
		if err != nil {
			if errors.Is(err, store.ErrNotFound) && c.requeueOrphan(job, "Nó removido; download recolocado na fila") {
				requeued = true
			}
			continue
		}
		if strings.HasPrefix(node.BaseURL, "demo://") {
			continue
		}
		prog, status, err := c.fetchAgentTask(ctx, node, job.ID)
		switch {
		case err == nil && status == http.StatusOK:
			c.applyReconciledProgress(job, prog)
		case err == nil && status == http.StatusNotFound:
			if c.requeueOrphan(job, "Nó reiniciou; download recolocado na fila") {
				requeued = true
			}
		default:
			offline := node.Status != domain.NodeOnline || now.Sub(node.LastSeenAt) > c.cfg.StaleJobAfter
			if offline && c.requeueOrphan(job, fmt.Sprintf("Nó %s offline; download recolocado na fila", node.Name)) {
				requeued = true
			}
		}
	}
	if requeued {
		c.pumpQueue()
	}
}

func (c *Controller) fetchAgentTask(ctx context.Context, node domain.Node, jobID string) (domain.AgentTaskProgress, int, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, node.BaseURL+"/agent/v1/tasks/"+jobID, nil)
	if err != nil {
		return domain.AgentTaskProgress{}, 0, err
	}
	req.Header.Set("Authorization", "Bearer "+node.AgentToken)
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return domain.AgentTaskProgress{}, 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return domain.AgentTaskProgress{}, resp.StatusCode, nil
	}
	var p domain.AgentTaskProgress
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64*1024)).Decode(&p); err != nil {
		return domain.AgentTaskProgress{}, resp.StatusCode, err
	}
	return p, resp.StatusCode, nil
}

// applyReconciledProgress records the agent's view of a task that stopped
// sending callbacks (lost callback or idle torrent); it also refreshes updatedAt.
func (c *Controller) applyReconciledProgress(stale domain.Job, p domain.AgentTaskProgress) {
	c.lockQueue()
	defer c.unlockQueue()
	job, err := c.store.GetJob(stale.ID)
	if err != nil || !job.State.IsActive() || !job.UpdatedAt.Equal(stale.UpdatedAt) {
		return // changed meanwhile; the fresher update wins
	}
	if p.State == "" {
		p.State = job.State
	}
	if _, err := c.applyProgress(job, p); err != nil {
		return
	}
}

// requeueOrphan moves a lost active job back to the queue, failing it once the
// automatic requeue budget is spent. Reports whether the job was requeued.
func (c *Controller) requeueOrphan(stale domain.Job, msg string) bool {
	c.lockQueue()
	defer c.unlockQueue()
	job, err := c.store.GetJob(stale.ID)
	if err != nil || !job.State.IsActive() || !job.UpdatedAt.Equal(stale.UpdatedAt) {
		return false
	}
	if job.RequeueCount >= c.cfg.MaxAutoRequeues {
		c.failJob(&job, fmt.Sprintf("O nó perdeu este download %d vezes seguidas; use Retomar para tentar de novo", job.RequeueCount))
		return false
	}
	job.RequeueCount++
	job.State = domain.JobQueued
	job.DownloadBps = 0
	job.UploadBps = 0
	job.Peers = 0
	if err := c.store.UpdateJob(job); err != nil {
		return false
	}
	_ = c.store.AddJobEvent(job.ID, domain.JobQueued, msg)
	c.broadcast("job.updated", job)
	if job.ParentJobID != "" {
		c.rollupParentJob(job.ParentJobID)
	}
	return true
}

// maybeReconcileNode runs an immediate reconciliation for nodeID when its
// heartbeat reports fewer running tasks than the controller expects there,
// which is what an agent restart looks like.
func (c *Controller) maybeReconcileNode(nodeID string, reportedActive int) {
	states := append(domain.ActiveJobStates(), domain.JobSeeding)
	jobs, err := c.store.ListJobsByStates(states, true)
	if err != nil {
		return
	}
	expected := 0
	for _, j := range jobs {
		if j.AssignedNodeID == nodeID {
			expected++
		}
	}
	if reportedActive >= expected {
		return
	}
	minAge := heartbeatReconcileGrace
	if c.cfg.StaleJobAfter < minAge {
		minAge = c.cfg.StaleJobAfter
	}
	go c.reconcile(context.Background(), nodeID, minAge)
}
