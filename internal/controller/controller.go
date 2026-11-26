package controller

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/selfstream-hub/enxame/internal/brand"
	"github.com/selfstream-hub/enxame/internal/domain"
	"github.com/selfstream-hub/enxame/internal/store"
	"github.com/selfstream-hub/kit-go/discovery"
	"github.com/selfstream-hub/kit-go/pairing"
)

// Config configures the Enxame controller.
type Config struct {
	ServerName       string
	DataDir          string
	PublicURL        string // Optional explicit HTTPS URL (e.g. Caddy/Tailscale)
	CallbackBaseURL  string // URL agents use to push progress back to controller (e.g. http://127.0.0.1:4640 or https://<mesh>:8640)
	TailscalePort    int
	SuiteDataRoot    string
	DemoMode         bool
	HTTPClient       *http.Client
	DiscoveryClient  *discovery.Client
	Now              func() time.Time
	PollInterval     time.Duration
	NodeOfflineAfter time.Duration
	// StaleJobAfter is how long an active job may go without updates before the
	// controller asks its agent whether it still runs it (default: 3x
	// PollInterval, at least 2 minutes).
	StaleJobAfter time.Duration
	// MaxAutoRequeues caps automatic requeues of a job whose node lost it
	// (default 3); after that the job fails with a readable message.
	MaxAutoRequeues int
}

// CreateJobRequest is the API payload for enqueueing a download job.
type CreateJobRequest struct {
	SourceType     domain.SourceType      `json:"sourceType"`
	SourceURI      string                 `json:"sourceUri"`
	TorrentB64     string                 `json:"torrentB64,omitempty"`
	Name           string                 `json:"name,omitempty"`
	Category       string                 `json:"category,omitempty"`
	PlacementMode  domain.PlacementMode   `json:"placementMode,omitempty"`
	TargetNodeID   string                 `json:"targetNodeId,omitempty"`
	TargetNodeIDs  []string               `json:"targetNodeIds,omitempty"`
	DestType       domain.DestinationType `json:"destType,omitempty"`
	DestTarget     string                 `json:"destTarget,omitempty"`
	DestSubpath    string                 `json:"destSubpath,omitempty"`
	SuiteApp       string                 `json:"suiteApp,omitempty"`
	MaxSeedRatio   *float64               `json:"maxSeedRatio,omitempty"`
	MaxDownBps     int64                  `json:"maxDownBps,omitempty"`
	MaxUpBps       int64                  `json:"maxUpBps,omitempty"`
	EstimatedBytes uint64                 `json:"estimatedBytes,omitempty"`
	RequiredTag    string                 `json:"requiredTag,omitempty"`
	// Priority: 1 = alta, 0 = normal (default), -1 = baixa. Clamped to [-1, 1].
	Priority int `json:"priority,omitempty"`
}

// RegisterNodeRequest registers a paired enxame-node with the controller.
type RegisterNodeRequest struct {
	ID            string   `json:"id,omitempty"`
	Name          string   `json:"name"`
	BaseURL       string   `json:"baseUrl"`
	AgentToken    string   `json:"agentToken"`
	MaxConcurrent int      `json:"maxConcurrent,omitempty"`
	MaxRxBps      int64    `json:"maxRxBps,omitempty"`
	Tags          []string `json:"tags,omitempty"`
	SuiteDataRoot string   `json:"suiteDataRoot,omitempty"`
}

// RegisterNodeResponse returns the created node along with the one-time heartbeat token.
type RegisterNodeResponse struct {
	Node           domain.Node `json:"node"`
	HeartbeatToken string      `json:"heartbeatToken"`
}

// Controller orchestrates mesh nodes, job queues, routing rules, schedules, and SSE updates.
type Controller struct {
	cfg        Config
	store      *store.Store
	pairing    *pairing.Server
	httpClient *http.Client
	discClient *discovery.Client
	now        func() time.Time

	sseMu      sync.RWMutex
	sseClients map[chan domain.SSEEvent]struct{}

	stopCh   chan struct{}
	stopOnce sync.Once

	// Queue management (see queue.go).
	queueMu     sync.Mutex
	pumpPending atomic.Bool
	reconciling atomic.Bool
}

// New constructs a Controller backed by store and pairing server.
func New(cfg Config, st *store.Store, pairSrv *pairing.Server) (*Controller, error) {
	if st == nil || pairSrv == nil {
		return nil, errors.New("store and pairing server are required")
	}
	if cfg.ServerName == "" {
		cfg.ServerName = brand.Current.DisplayName
	}
	if cfg.TailscalePort <= 0 {
		cfg.TailscalePort = brand.Current.ControllerTailscalePort
	}
	if cfg.HTTPClient == nil {
		cfg.HTTPClient = &http.Client{Timeout: 15 * time.Second}
	}
	if cfg.DiscoveryClient == nil {
		cfg.DiscoveryClient = discovery.NewClient(discovery.ClientOptions{Timeout: 2 * time.Second})
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.PollInterval <= 0 {
		cfg.PollInterval = 10 * time.Second
	}
	if cfg.NodeOfflineAfter <= 0 {
		cfg.NodeOfflineAfter = 45 * time.Second
	}
	if cfg.StaleJobAfter <= 0 {
		cfg.StaleJobAfter = 3 * cfg.PollInterval
		if cfg.StaleJobAfter < minStaleJobAfter {
			cfg.StaleJobAfter = minStaleJobAfter
		}
	}
	if cfg.MaxAutoRequeues <= 0 {
		cfg.MaxAutoRequeues = 3
	}

	c := &Controller{
		cfg:        cfg,
		store:      st,
		pairing:    pairSrv,
		httpClient: cfg.HTTPClient,
		discClient: cfg.DiscoveryClient,
		now:        cfg.Now,
		sseClients: make(map[chan domain.SSEEvent]struct{}),
		stopCh:     make(chan struct{}),
	}

	if cfg.DemoMode {
		c.seedDemoData()
	}

	return c, nil
}

// StartBackground launches periodic node health polling, orphaned-job
// reconciliation and queue pumping.
func (c *Controller) StartBackground(ctx context.Context) {
	go func() {
		// Dispatch jobs left queued by a previous run as soon as we start.
		c.pumpQueue()
		ticker := time.NewTicker(c.cfg.PollInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-c.stopCh:
				return
			case <-ticker.C:
				c.RefreshAllNodes(ctx)
				c.ReconcileStaleJobs(ctx)
				c.pumpQueue()
			}
		}
	}()
}

// Close shuts down background loops and closes SSE subscribers.
func (c *Controller) Close() {
	c.stopOnce.Do(func() {
		close(c.stopCh)
	})
}

// SetCallbackBaseURL updates the URL agents use to push task progress callbacks.
func (c *Controller) SetCallbackBaseURL(raw string) {
	c.cfg.CallbackBaseURL = strings.TrimRight(strings.TrimSpace(raw), "/")
}

// SubscribeSSE registers a channel to receive live controller events.
func (c *Controller) SubscribeSSE() (chan domain.SSEEvent, func()) {
	ch := make(chan domain.SSEEvent, 32)
	c.sseMu.Lock()
	c.sseClients[ch] = struct{}{}
	c.sseMu.Unlock()

	cancel := func() {
		c.sseMu.Lock()
		delete(c.sseClients, ch)
		c.sseMu.Unlock()
	}
	return ch, cancel
}

func (c *Controller) broadcast(eventType string, payload any) {
	ev := domain.SSEEvent{
		Type:      eventType,
		Payload:   payload,
		Timestamp: c.now().UTC(),
	}
	c.sseMu.RLock()
	for ch := range c.sseClients {
		select {
		case ch <- ev:
		default:
			// Drop slow client events instead of blocking orchestration.
		}
	}
	c.sseMu.RUnlock()
}

// RegisterNode pairs/registers an enxame-node with the controller and probes its status if reachable.
func (c *Controller) RegisterNode(ctx context.Context, req RegisterNodeRequest) (RegisterNodeResponse, error) {
	if strings.TrimSpace(req.Name) == "" {
		return RegisterNodeResponse{}, errors.New("node name is required")
	}
	baseURL := strings.TrimRight(strings.TrimSpace(req.BaseURL), "/")
	if u, err := url.Parse(baseURL); err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return RegisterNodeResponse{}, errors.New("valid http(s) baseUrl is required")
	}
	if strings.TrimSpace(req.AgentToken) == "" {
		return RegisterNodeResponse{}, errors.New("agentToken is required")
	}

	id := strings.TrimSpace(req.ID)
	if id == "" {
		id = randomID("node")
	}
	hbToken, err := pairing.GenerateDeviceToken()
	if err != nil {
		return RegisterNodeResponse{}, err
	}

	now := c.now().UTC()
	maxConc := req.MaxConcurrent
	if maxConc <= 0 {
		maxConc = 3
	}
	node := domain.Node{
		ID:            id,
		Name:          strings.TrimSpace(req.Name),
		BaseURL:       baseURL,
		TokenHash:     pairing.SHA256Hex(hbToken),
		AgentToken:    strings.TrimSpace(req.AgentToken),
		Status:        domain.NodeOffline,
		Engine:        "native",
		MaxConcurrent: maxConc,
		MaxRxBps:      req.MaxRxBps,
		Tags:          req.Tags,
		Capabilities:  []string{},
		SuiteDataRoot: strings.TrimSpace(req.SuiteDataRoot),
		LastSeenAt:    now,
		CreatedAt:     now,
	}

	if err := c.store.UpsertNode(node); err != nil {
		return RegisterNodeResponse{}, err
	}

	// Best-effort initial probe to capture live capacity immediately.
	if probed, err := c.RefreshNode(ctx, node.ID); err == nil {
		node = probed
	}

	c.broadcast("node.updated", node)
	return RegisterNodeResponse{Node: node, HeartbeatToken: hbToken}, nil
}

// RefreshNode pulls live capacity from a node agent's GET /agent/v1/status endpoint.
func (c *Controller) RefreshNode(ctx context.Context, nodeID string) (domain.Node, error) {
	node, err := c.store.GetNode(nodeID)
	if err != nil {
		return domain.Node{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, node.BaseURL+"/agent/v1/status", nil)
	if err != nil {
		return node, err
	}
	req.Header.Set("Authorization", "Bearer "+node.AgentToken)
	resp, err := c.httpClient.Do(req)
	if err != nil {
		if c.now().UTC().Sub(node.LastSeenAt) > c.cfg.NodeOfflineAfter {
			node.Status = domain.NodeOffline
			_ = c.store.UpsertNode(node)
			c.broadcast("node.updated", node)
		}
		return node, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return node, fmt.Errorf("node %s returned HTTP %d", node.Name, resp.StatusCode)
	}
	var capSnap domain.NodeCapacity
	if err := json.NewDecoder(io.LimitReader(resp.Body, 64*1024)).Decode(&capSnap); err != nil {
		return node, err
	}
	applyCapacity(&node, capSnap, c.now().UTC())
	if err := c.store.UpsertNode(node); err != nil {
		return node, err
	}
	c.broadcast("node.updated", node)
	return node, nil
}

// RefreshAllNodes refreshes every registered node concurrently.
func (c *Controller) RefreshAllNodes(ctx context.Context) {
	nodes, err := c.store.ListNodes()
	if err != nil {
		return
	}
	var wg sync.WaitGroup
	for _, n := range nodes {
		if n.BaseURL == "" || strings.HasPrefix(n.BaseURL, "demo://") {
			continue
		}
		wg.Add(1)
		go func(id string) {
			defer wg.Done()
			_, _ = c.RefreshNode(ctx, id)
		}(n.ID)
	}
	wg.Wait()
}

// HandleNodeHeartbeat validates a node's Bearer heartbeat token and updates its live capacity.
func (c *Controller) HandleNodeHeartbeat(nodeID, bearerToken string, capSnap domain.NodeCapacity) (domain.Node, error) {
	node, err := c.store.GetNode(nodeID)
	if err != nil {
		return domain.Node{}, err
	}
	if bearerToken == "" || !pairing.ConstantTimeHexEquals(node.TokenHash, pairing.SHA256Hex(bearerToken)) {
		return domain.Node{}, errors.New("unauthorized node heartbeat token")
	}
	applyCapacity(&node, capSnap, c.now().UTC())
	if err := c.store.UpsertNode(node); err != nil {
		return domain.Node{}, err
	}
	c.broadcast("node.updated", node)
	// Fewer agent tasks than expected usually means the agent restarted and lost them.
	c.maybeReconcileNode(node.ID, capSnap.ActiveJobs)
	// Fresh capacity may unblock jobs waiting for this node. Async so the
	// agent's heartbeat request never waits on dispatches.
	go c.pumpQueue()
	return node, nil
}

func applyCapacity(node *domain.Node, capSnap domain.NodeCapacity, now time.Time) {
	node.Status = domain.NodeOnline
	if capSnap.Engine != "" {
		node.Engine = capSnap.Engine
	}
	node.FreeBytes = capSnap.FreeBytes
	node.TotalBytes = capSnap.TotalBytes
	node.ActiveJobs = capSnap.ActiveJobs
	if capSnap.MaxConcurrent > 0 {
		node.MaxConcurrent = capSnap.MaxConcurrent
	}
	node.RxBps = capSnap.RxBps
	node.TxBps = capSnap.TxBps
	if len(capSnap.Capabilities) > 0 {
		node.Capabilities = capSnap.Capabilities
	}
	if len(capSnap.Tags) > 0 && len(node.Tags) == 0 {
		node.Tags = capSnap.Tags
	}
	if capSnap.SuiteDataRoot != "" {
		node.SuiteDataRoot = capSnap.SuiteDataRoot
	}
	node.LastSeenAt = now
}

// JobInspection previews all auto-filled fields, matching routing rule, and predicted target node.
type JobInspection struct {
	SourceType       domain.SourceType      `json:"sourceType"`
	Name             string                 `json:"name"`
	Category         string                 `json:"category,omitempty"`
	CategoryAuto     bool                   `json:"categoryAuto"`
	MatchedRuleID    string                 `json:"matchedRuleId,omitempty"`
	MatchedRuleName  string                 `json:"matchedRuleName,omitempty"`
	DestType         domain.DestinationType `json:"destType"`
	SuiteApp         string                 `json:"suiteApp,omitempty"`
	DestTarget       string                 `json:"destTarget,omitempty"`
	DestSubpath      string                 `json:"destSubpath,omitempty"`
	PlacementMode    domain.PlacementMode   `json:"placementMode"`
	AssignedNodeID   string                 `json:"assignedNodeId,omitempty"`
	AssignedNodeName string                 `json:"assignedNodeName,omitempty"`
	MaxSeedRatio     float64                `json:"maxSeedRatio"`
}

// InspectJob infers source type, display name, category, matching rule, and target node without creating a job.
func (c *Controller) InspectJob(req CreateJobRequest) (JobInspection, error) {
	srcType := req.SourceType
	if srcType == "" {
		srcType = domain.InferSourceType(req.SourceURI, req.TorrentB64)
	}
	if srcType == "" {
		return JobInspection{}, errors.New("sourceUri or torrentB64 is required")
	}

	name := strings.TrimSpace(req.Name)
	if name == "" {
		name = domain.InferJobName(req.SourceURI, req.TorrentB64, srcType)
	}

	category := strings.TrimSpace(req.Category)
	categoryAuto := false
	if category == "" {
		if inferred := domain.InferCategory(name, req.SourceURI, srcType); inferred != "" {
			category = inferred
			categoryAuto = true
		}
	}

	settings, err := c.store.GetSettings()
	if err != nil {
		return JobInspection{}, err
	}
	rules, err := c.store.ListRules()
	if err != nil {
		return JobInspection{}, err
	}

	res := domain.EvaluateRules(domain.RuleMatchInput{
		Name:       name,
		Category:   category,
		SourceType: srcType,
		SourceURI:  req.SourceURI,
	}, rules)

	placement := req.PlacementMode
	if placement == "" && res.Matched && res.PlacementMode != "" {
		placement = res.PlacementMode
	}
	if placement == "" {
		placement = domain.PlacementFreest
	}

	targetNodeID := strings.TrimSpace(req.TargetNodeID)
	if targetNodeID == "" && res.Matched && res.TargetNodeID != "" {
		targetNodeID = res.TargetNodeID
	}

	destType := req.DestType
	destTarget := strings.TrimSpace(req.DestTarget)
	destSubpath := strings.TrimSpace(req.DestSubpath)
	suiteApp := strings.TrimSpace(req.SuiteApp)

	if destType == "" {
		if res.Matched && res.DestType != "" {
			destType = res.DestType
			if destTarget == "" {
				destTarget = res.DestTarget
			}
			if destSubpath == "" {
				destSubpath = res.DestSubpath
			}
			if suiteApp == "" {
				suiteApp = res.SuiteApp
			}
		} else {
			destType = domain.DestinationType(settings.DefaultDestType)
			if destType == "" {
				destType = domain.DestLocal
			}
		}
	}

	maxSeedRatio := settings.DefaultSeedRatio
	if res.Matched && res.MaxSeedRatio > 0 {
		maxSeedRatio = res.MaxSeedRatio
	}
	if req.MaxSeedRatio != nil {
		maxSeedRatio = *req.MaxSeedRatio
	}

	ins := JobInspection{
		SourceType:      srcType,
		Name:            name,
		Category:        category,
		CategoryAuto:    categoryAuto,
		MatchedRuleID:   res.RuleID,
		MatchedRuleName: res.RuleName,
		DestType:        destType,
		SuiteApp:        suiteApp,
		DestTarget:      destTarget,
		DestSubpath:     destSubpath,
		PlacementMode:   placement,
		MaxSeedRatio:    maxSeedRatio,
	}

	if nodes, err := c.store.ListNodes(); err == nil {
		if selected, err := domain.SelectNodes(domain.PlacementRequest{
			Mode:           placement,
			TargetNodeID:   targetNodeID,
			TargetNodeIDs:  req.TargetNodeIDs,
			EstimatedBytes: req.EstimatedBytes,
			SafetyMarginB:  settings.DiskSafetyMarginB,
			RequiredTag:    req.RequiredTag,
		}, nodes); err == nil && len(selected) > 0 {
			ins.AssignedNodeID = selected[0].ID
			ins.AssignedNodeName = selected[0].Name
		}
	}

	return ins, nil
}

// CreateJob applies routing rules, selects target node(s), stores the job(s), and dispatches to agents.
func (c *Controller) CreateJob(ctx context.Context, req CreateJobRequest) (domain.Job, []domain.Job, error) {
	srcType := req.SourceType
	if srcType == "" {
		srcType = domain.InferSourceType(req.SourceURI, req.TorrentB64)
	}
	if srcType == "" {
		return domain.Job{}, nil, errors.New("sourceUri or torrentB64 is required")
	}
	if srcType != domain.SourceTorrent && strings.TrimSpace(req.SourceURI) == "" {
		return domain.Job{}, nil, errors.New("sourceUri is required")
	}

	name := strings.TrimSpace(req.Name)
	if name == "" {
		name = domain.InferJobName(req.SourceURI, req.TorrentB64, srcType)
	}

	category := strings.TrimSpace(req.Category)
	if category == "" {
		category = domain.InferCategory(name, req.SourceURI, srcType)
	}

	settings, err := c.store.GetSettings()
	if err != nil {
		return domain.Job{}, nil, err
	}
	rules, err := c.store.ListRules()
	if err != nil {
		return domain.Job{}, nil, err
	}

	res := domain.EvaluateRules(domain.RuleMatchInput{
		Name:       name,
		Category:   category,
		SourceType: srcType,
		SourceURI:  req.SourceURI,
	}, rules)

	placement := req.PlacementMode
	if placement == "" && res.Matched && res.PlacementMode != "" {
		placement = res.PlacementMode
	}
	if placement == "" {
		placement = domain.PlacementFreest
	}

	targetNodeID := strings.TrimSpace(req.TargetNodeID)
	if targetNodeID == "" && res.Matched && res.TargetNodeID != "" {
		targetNodeID = res.TargetNodeID
	}

	destType := req.DestType
	destTarget := strings.TrimSpace(req.DestTarget)
	destSubpath := strings.TrimSpace(req.DestSubpath)
	suiteApp := strings.TrimSpace(req.SuiteApp)

	if destType == "" {
		if res.Matched && res.DestType != "" {
			destType = res.DestType
			if destTarget == "" {
				destTarget = res.DestTarget
			}
			if destSubpath == "" {
				destSubpath = res.DestSubpath
			}
			if suiteApp == "" {
				suiteApp = res.SuiteApp
			}
		} else {
			destType = domain.DestinationType(settings.DefaultDestType)
			if destType == "" {
				destType = domain.DestLocal
			}
		}
	}

	maxSeedRatio := settings.DefaultSeedRatio
	if res.Matched && res.MaxSeedRatio > 0 {
		maxSeedRatio = res.MaxSeedRatio
	}
	if req.MaxSeedRatio != nil {
		maxSeedRatio = *req.MaxSeedRatio
	}

	downBps, upBps := domain.EffectiveBandwidthLimits(settings, req.MaxDownBps, req.MaxUpBps, c.now())

	nodes, err := c.store.ListNodes()
	if err != nil {
		return domain.Job{}, nil, err
	}
	selected, err := domain.SelectNodes(domain.PlacementRequest{
		Mode:           placement,
		TargetNodeID:   targetNodeID,
		TargetNodeIDs:  req.TargetNodeIDs,
		EstimatedBytes: req.EstimatedBytes,
		SafetyMarginB:  settings.DiskSafetyMarginB,
		RequiredTag:    req.RequiredTag,
	}, nodes)
	if err != nil {
		return domain.Job{}, nil, err
	}

	now := c.now().UTC()
	baseJob := domain.Job{
		ID:             randomID("job"),
		SourceType:     srcType,
		SourceURI:      strings.TrimSpace(req.SourceURI),
		TorrentB64:     req.TorrentB64,
		Name:           name,
		Category:       category,
		PlacementMode:  placement,
		TargetNodeID:   targetNodeID,
		TargetNodeIDs:  req.TargetNodeIDs,
		DestType:       destType,
		DestTarget:     destTarget,
		DestSubpath:    destSubpath,
		SuiteApp:       suiteApp,
		State:          domain.JobQueued,
		MaxSeedRatio:   maxSeedRatio,
		MaxDownBps:     downBps,
		MaxUpBps:       upBps,
		EstimatedBytes: req.EstimatedBytes,
		RequiredTag:    req.RequiredTag,
		Priority:       domain.ClampPriority(req.Priority),
		CreatedAt:      now,
		UpdatedAt:      now,
	}

	// The slot decision and the dispatch happen under the queue lock so
	// concurrent creations/pumps never exceed MaxActiveJobs. The dispatch HTTP
	// call must outlive the API request that triggered it.
	dispatchCtx := context.WithoutCancel(ctx)
	c.lockQueue()
	defer c.unlockQueue()
	free, err := c.freeSlotsLocked(settings)
	if err != nil {
		return domain.Job{}, nil, err
	}
	queuedMsg := queuedLimitMessage(settings.MaxActiveJobs)

	if placement == domain.PlacementFanout && len(selected) > 1 {
		baseJob.State = domain.JobDispatching
		if err := c.store.CreateJob(baseJob); err != nil {
			return domain.Job{}, nil, err
		}
		_ = c.store.AddJobEvent(baseJob.ID, domain.JobDispatching, fmt.Sprintf("Fan-out para %d nós", len(selected)))
		c.broadcast("job.created", baseJob)

		children := make([]domain.Job, 0, len(selected))
		anyQueued := false
		for _, node := range selected {
			child := baseJob
			child.ID = randomID("job")
			child.ParentJobID = baseJob.ID
			child.PlacementMode = domain.PlacementManual
			child.TargetNodeID = node.ID
			child.AssignedNodeID = node.ID
			if free == 0 {
				child.State = domain.JobQueued
				if err := c.store.CreateJob(child); err != nil {
					return baseJob, children, err
				}
				_ = c.store.AddJobEvent(child.ID, domain.JobQueued, queuedMsg)
				c.broadcast("job.created", child)
				anyQueued = true
				children = append(children, child)
				continue
			}
			child.State = domain.JobDispatching
			if err := c.store.CreateJob(child); err != nil {
				return baseJob, children, err
			}
			_ = c.store.AddJobEvent(child.ID, domain.JobDispatching, fmt.Sprintf("Despachado para nó %s", node.Name))
			if c.dispatchToNode(dispatchCtx, &child, node, nodes) == dispatchStarted {
				free--
			}
			if child.State == domain.JobQueued {
				anyQueued = true
			}
			children = append(children, child)
		}
		if anyQueued {
			c.rollupParentJob(baseJob.ID)
			if fresh, err := c.store.GetJob(baseJob.ID); err == nil {
				baseJob = fresh
			}
		}
		return baseJob, children, nil
	}

	chosen := selected[0]
	baseJob.AssignedNodeID = chosen.ID
	if free == 0 {
		baseJob.State = domain.JobQueued
		if err := c.store.CreateJob(baseJob); err != nil {
			return domain.Job{}, nil, err
		}
		if res.Matched {
			_ = c.store.AddJobEvent(baseJob.ID, domain.JobQueued, fmt.Sprintf("Regra %q aplicada -> destino %s", res.RuleName, baseJob.DestType))
		}
		_ = c.store.AddJobEvent(baseJob.ID, domain.JobQueued, queuedMsg)
		c.broadcast("job.created", baseJob)
		return baseJob, nil, nil
	}
	baseJob.State = domain.JobDispatching
	if err := c.store.CreateJob(baseJob); err != nil {
		return domain.Job{}, nil, err
	}
	if res.Matched {
		_ = c.store.AddJobEvent(baseJob.ID, domain.JobQueued, fmt.Sprintf("Regra %q aplicada -> destino %s", res.RuleName, baseJob.DestType))
	}
	_ = c.store.AddJobEvent(baseJob.ID, domain.JobDispatching, fmt.Sprintf("Despachado para nó %s", chosen.Name))
	c.broadcast("job.created", baseJob)

	c.dispatchToNode(dispatchCtx, &baseJob, chosen, nodes)
	return baseJob, nil, nil
}

type dispatchOutcome int

const (
	dispatchStarted dispatchOutcome = iota // agent accepted (or demo node)
	dispatchFailed                         // job marked failed
	dispatchBusy                           // agent answered 429; job requeued
)

func (c *Controller) dispatchToNode(ctx context.Context, job *domain.Job, execNode domain.Node, allNodes []domain.Node) dispatchOutcome {
	// Resolve cross-node transfer target when destType == node or suite_inbox hosted on another node.
	var targetNodeURL, targetNodeToken string
	if job.DestType == domain.DestNode && job.DestTarget != "" && job.DestTarget != execNode.ID {
		for _, n := range allNodes {
			if n.ID == job.DestTarget || strings.EqualFold(n.Name, job.DestTarget) {
				targetNodeURL = n.BaseURL
				targetNodeToken = n.AgentToken
				break
			}
		}
	} else if job.DestType == domain.DestSuiteInbox && execNode.SuiteDataRoot == "" {
		// Find a node hosting SUITE_DATA_ROOT (e.g. homelab) to receive the inbox delivery.
		for _, n := range allNodes {
			if n.ID != execNode.ID && n.Status == domain.NodeOnline && n.SuiteDataRoot != "" {
				targetNodeURL = n.BaseURL
				targetNodeToken = n.AgentToken
				break
			}
		}
	}

	callbackURL := ""
	if c.cfg.CallbackBaseURL != "" {
		callbackURL = c.cfg.CallbackBaseURL + "/v1/jobs/" + job.ID + "/progress"
	}

	payload := domain.AgentTaskRequest{
		JobID:           job.ID,
		SourceType:      job.SourceType,
		SourceURI:       job.SourceURI,
		TorrentB64:      job.TorrentB64,
		Name:            job.Name,
		DestType:        job.DestType,
		DestTarget:      job.DestTarget,
		DestSubpath:     job.DestSubpath,
		SuiteApp:        job.SuiteApp,
		TargetNodeURL:   targetNodeURL,
		TargetNodeToken: targetNodeToken,
		MaxDownBps:      job.MaxDownBps,
		MaxUpBps:        job.MaxUpBps,
		MaxSeedRatio:    job.MaxSeedRatio,
		CallbackURL:     callbackURL,
		CallbackToken:   execNode.AgentToken, // node sends its own shared auth token back
	}

	if strings.HasPrefix(execNode.BaseURL, "demo://") {
		job.State = domain.JobDownloading
		job.Progress = 0.25
		_ = c.store.UpdateJob(*job)
		c.broadcast("job.updated", *job)
		return dispatchStarted
	}

	b, _ := json.Marshal(payload)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, execNode.BaseURL+"/agent/v1/tasks", bytes.NewReader(b))
	if err != nil {
		c.failJob(job, err.Error())
		return dispatchFailed
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+execNode.AgentToken)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		c.failJob(job, fmt.Sprintf("dispatch to %s failed: %v", execNode.Name, err))
		return dispatchFailed
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusTooManyRequests {
		// node_at_capacity is backpressure, not a failure: wait for a free slot.
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		c.requeueBusy(job, execNode)
		return dispatchBusy
	}
	if resp.StatusCode >= 300 {
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		c.failJob(job, fmt.Sprintf("node %s rejected task (HTTP %d): %s", execNode.Name, resp.StatusCode, strings.TrimSpace(string(raw))))
		return dispatchFailed
	}

	job.State = domain.JobDownloading
	_ = c.store.UpdateJob(*job)
	c.broadcast("job.updated", *job)
	return dispatchStarted
}

func (c *Controller) failJob(job *domain.Job, msg string) {
	job.State = domain.JobFailed
	job.ErrorMsg = msg
	job.DownloadBps = 0
	job.UploadBps = 0
	_ = c.store.UpdateJob(*job)
	_ = c.store.AddJobEvent(job.ID, domain.JobFailed, msg)
	c.broadcast("job.updated", *job)
	if job.ParentJobID != "" {
		c.rollupParentJob(job.ParentJobID)
	}
	c.pumpQueue()
}

// HandleAgentProgress updates a job from an authenticated node callback.
func (c *Controller) HandleAgentProgress(jobID, bearerToken string, p domain.AgentTaskProgress) (domain.Job, error) {
	job, err := c.store.GetJob(jobID)
	if err != nil {
		return domain.Job{}, err
	}
	node, err := c.store.GetNode(job.AssignedNodeID)
	if err != nil {
		return domain.Job{}, errors.New("assigned node not found")
	}
	// Accept either node's agent token or node's heartbeat token hash.
	validAgentTok := bearerToken != "" && pairing.ConstantTimeHexEquals(pairing.SHA256Hex(node.AgentToken), pairing.SHA256Hex(bearerToken))
	validHBTok := bearerToken != "" && pairing.ConstantTimeHexEquals(node.TokenHash, pairing.SHA256Hex(bearerToken))
	if !validAgentTok && !validHBTok {
		return domain.Job{}, errors.New("unauthorized agent progress callback")
	}
	return c.applyProgress(job, p)
}

// applyProgress merges an agent progress snapshot into job and persists it.
func (c *Controller) applyProgress(job domain.Job, p domain.AgentTaskProgress) (domain.Job, error) {
	prevState := job.State
	job.State = p.State
	if p.Name != "" {
		job.Name = p.Name
	}
	job.Progress = p.Progress
	if p.TotalBytes > 0 {
		job.TotalBytes = p.TotalBytes
	}
	if p.DownloadedBytes > 0 {
		job.DownloadedBytes = p.DownloadedBytes
	}
	if p.UploadedBytes > 0 {
		job.UploadedBytes = p.UploadedBytes
	}
	job.DownloadBps = p.DownloadBps
	job.UploadBps = p.UploadBps
	job.Peers = p.Peers
	job.SeedRatio = p.SeedRatio
	if p.SHA256 != "" {
		job.SHA256 = p.SHA256
	}
	if p.FinalPath != "" {
		job.FinalPath = p.FinalPath
	}
	job.ErrorMsg = p.ErrorMsg
	if p.State == domain.JobCompleted && job.CompletedAt == nil {
		now := c.now().UTC()
		job.CompletedAt = &now
	}

	if err := c.store.UpdateJob(job); err != nil {
		return domain.Job{}, err
	}
	if prevState != job.State {
		msg := fmt.Sprintf("Estado alterado para %s", job.State)
		if job.FinalPath != "" {
			msg = fmt.Sprintf("Concluído em %s (SHA-256 %s…)", job.FinalPath, shortHash(job.SHA256))
		} else if job.ErrorMsg != "" {
			msg = job.ErrorMsg
		}
		_ = c.store.AddJobEvent(job.ID, job.State, msg)
	}
	c.broadcast("job.updated", job)

	if job.ParentJobID != "" {
		c.rollupParentJob(job.ParentJobID)
	}
	if prevState.IsActive() && !job.State.IsActive() {
		// A slot was freed (completed, failed, seeding, paused...). Async so an
		// agent progress callback never waits on dispatches to other nodes.
		go c.pumpQueue()
	}
	return job, nil
}

func (c *Controller) rollupParentJob(parentID string) {
	parent, err := c.store.GetJob(parentID)
	if err != nil {
		return
	}
	children, err := c.store.ListChildJobs(parentID)
	if err != nil || len(children) == 0 {
		return
	}
	var sumProg float64
	var sumDown, sumUp, sumTotal, sumDL int64
	allCompleted := true
	anyFailed := false
	anyActive := false
	anyRunning := false
	anyQueued := false

	for _, ch := range children {
		sumProg += ch.Progress
		sumDown += ch.DownloadBps
		sumUp += ch.UploadBps
		sumTotal += ch.TotalBytes
		sumDL += ch.DownloadedBytes
		if ch.State != domain.JobCompleted {
			allCompleted = false
		}
		if ch.State == domain.JobFailed {
			anyFailed = true
		}
		if !ch.State.IsTerminal() {
			anyActive = true
		}
		if ch.State.IsActive() || ch.State == domain.JobSeeding {
			anyRunning = true
		}
		if ch.State == domain.JobQueued {
			anyQueued = true
		}
	}
	parent.Progress = sumProg / float64(len(children))
	parent.DownloadBps = sumDown
	parent.UploadBps = sumUp
	parent.TotalBytes = sumTotal
	parent.DownloadedBytes = sumDL
	if allCompleted {
		parent.State = domain.JobCompleted
		now := c.now().UTC()
		parent.CompletedAt = &now
	} else if !anyActive && anyFailed {
		parent.State = domain.JobFailed
	} else if anyQueued && !anyRunning {
		parent.State = domain.JobQueued
	} else {
		parent.State = domain.JobDownloading
	}
	_ = c.store.UpdateJob(parent)
	c.broadcast("job.updated", parent)
}

// PauseJob pauses an active job on its assigned node (retaining .part file for resume).
func (c *Controller) PauseJob(ctx context.Context, jobID string) (domain.Job, error) {
	c.lockQueue()
	defer c.unlockQueue()
	job, err := c.store.GetJob(jobID)
	if err != nil {
		return domain.Job{}, err
	}
	if job.AssignedNodeID != "" {
		if node, err := c.store.GetNode(job.AssignedNodeID); err == nil && !strings.HasPrefix(node.BaseURL, "demo://") {
			_ = c.postAgentCommand(ctx, node, "/agent/v1/tasks/"+job.ID+"/pause", nil)
		}
	}
	job.State = domain.JobPaused
	job.DownloadBps = 0
	job.UploadBps = 0
	if err := c.store.UpdateJob(job); err != nil {
		return domain.Job{}, err
	}
	_ = c.store.AddJobEvent(job.ID, domain.JobPaused, "Pausado pelo usuário")
	c.broadcast("job.updated", job)
	if job.ParentJobID != "" {
		c.rollupParentJob(job.ParentJobID)
	}
	c.pumpQueue()
	return job, nil
}

// ResumeJob resumes a paused or failed job on its assigned (or newly selected)
// node. When MaxActiveJobs is reached the job goes back to `queued` instead.
func (c *Controller) ResumeJob(ctx context.Context, jobID string) (domain.Job, error) {
	c.lockQueue()
	defer c.unlockQueue()
	job, err := c.store.GetJob(jobID)
	if err != nil {
		return domain.Job{}, err
	}
	settings, err := c.store.GetSettings()
	if err != nil {
		return domain.Job{}, err
	}
	// A manual resume restores the automatic requeue budget.
	job.RequeueCount = 0
	if !job.State.IsActive() {
		free, err := c.freeSlotsLocked(settings)
		if err != nil {
			return domain.Job{}, err
		}
		if free == 0 {
			job.ErrorMsg = ""
			job.State = domain.JobQueued
			job.DownloadBps = 0
			job.UploadBps = 0
			if err := c.store.UpdateJob(job); err != nil {
				return domain.Job{}, err
			}
			_ = c.store.AddJobEvent(job.ID, domain.JobQueued, queuedLimitMessage(settings.MaxActiveJobs))
			c.broadcast("job.updated", job)
			if job.ParentJobID != "" {
				c.rollupParentJob(job.ParentJobID)
			}
			return job, nil
		}
	}
	nodes, err := c.store.ListNodes()
	if err != nil {
		return domain.Job{}, err
	}
	var execNode domain.Node
	found := false
	for _, n := range nodes {
		if n.ID == job.AssignedNodeID && n.Status == domain.NodeOnline {
			execNode = n
			found = true
			break
		}
	}
	if !found {
		sel, err := domain.SelectNodes(domain.PlacementRequest{Mode: domain.PlacementFreest}, nodes)
		if err != nil {
			return domain.Job{}, err
		}
		execNode = sel[0]
		job.AssignedNodeID = execNode.ID
	}
	job.ErrorMsg = ""
	job.State = domain.JobDispatching
	if err := c.store.UpdateJob(job); err != nil {
		return domain.Job{}, err
	}
	_ = c.store.AddJobEvent(job.ID, domain.JobDispatching, fmt.Sprintf("Retomado no nó %s", execNode.Name))
	c.dispatchToNode(context.WithoutCancel(ctx), &job, execNode, nodes)
	if job.ParentJobID != "" {
		c.rollupParentJob(job.ParentJobID)
	}
	return job, nil
}

// CancelJob cancels a job and instructs the node to purge temporary files.
func (c *Controller) CancelJob(ctx context.Context, jobID string) (domain.Job, error) {
	c.lockQueue()
	defer c.unlockQueue()
	job, err := c.store.GetJob(jobID)
	if err != nil {
		return domain.Job{}, err
	}
	if job.AssignedNodeID != "" {
		if node, err := c.store.GetNode(job.AssignedNodeID); err == nil && !strings.HasPrefix(node.BaseURL, "demo://") {
			_ = c.postAgentCommand(ctx, node, "/agent/v1/tasks/"+job.ID+"/cancel", nil)
		}
	}
	job.State = domain.JobCancelled
	job.DownloadBps = 0
	job.UploadBps = 0
	if err := c.store.UpdateJob(job); err != nil {
		return domain.Job{}, err
	}
	_ = c.store.AddJobEvent(job.ID, domain.JobCancelled, "Cancelado e temporários limpos")
	c.broadcast("job.updated", job)
	if job.ParentJobID != "" {
		c.rollupParentJob(job.ParentJobID)
	}
	c.pumpQueue()
	return job, nil
}

// UpdateSettings saves settings and pushes effective bandwidth caps to all online nodes.
func (c *Controller) UpdateSettings(ctx context.Context, cfg domain.BandwidthSettings) (domain.BandwidthSettings, error) {
	if cfg.MaxActiveJobs < 0 || cfg.MaxActiveJobs > domain.MaxActiveJobsLimit {
		return cfg, invalid("O máximo de downloads simultâneos deve estar entre 0 (sem limite) e %d.", domain.MaxActiveJobsLimit)
	}
	if err := c.store.SaveSettings(cfg); err != nil {
		return cfg, err
	}
	downBps, upBps := domain.EffectiveBandwidthLimits(cfg, 0, 0, c.now())
	nodes, _ := c.store.ListNodes()
	for _, n := range nodes {
		if n.Status == domain.NodeOnline && !strings.HasPrefix(n.BaseURL, "demo://") {
			_ = c.postAgentCommand(ctx, n, "/agent/v1/limits", map[string]int64{
				"maxDownBps": downBps,
				"maxUpBps":   upBps,
			})
		}
	}
	c.broadcast("settings.updated", cfg)
	// A higher (or removed) limit frees slots for queued jobs.
	c.pumpQueue()
	return cfg, nil
}

// TriggerCleanup triggers temp file cleanup on all online nodes.
func (c *Controller) TriggerCleanup(ctx context.Context) map[string]any {
	settings, _ := c.store.GetSettings()
	age := settings.TempCleanupHours
	if age <= 0 {
		age = 24
	}
	nodes, _ := c.store.ListNodes()
	cleaned := 0
	for _, n := range nodes {
		if n.Status == domain.NodeOnline && !strings.HasPrefix(n.BaseURL, "demo://") {
			if err := c.postAgentCommand(ctx, n, "/agent/v1/cleanup", map[string]int{"maxAgeHours": age}); err == nil {
				cleaned++
			}
		}
	}
	return map[string]any{"ok": true, "nodesNotified": cleaned, "maxAgeHours": age}
}

func (c *Controller) postAgentCommand(ctx context.Context, node domain.Node, endpoint string, body any) error {
	var rdr io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rdr = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, node.BaseURL+endpoint, rdr)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Authorization", "Bearer "+node.AgentToken)
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return err
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	_ = resp.Body.Close()
	if resp.StatusCode >= 300 {
		return fmt.Errorf("agent HTTP %d", resp.StatusCode)
	}
	return nil
}

func (c *Controller) seedDemoData() {
	existingNodes, _ := c.store.ListNodes()
	if len(existingNodes) > 0 {
		return
	}
	now := c.now().UTC()
	_ = c.store.UpsertNode(domain.Node{
		ID:            "demo-homelab",
		Name:          "HomeLab (Demo)",
		BaseURL:       "demo://homelab",
		TokenHash:     pairing.SHA256Hex("demo-homelab-token"),
		AgentToken:    "demo-homelab-agent",
		Status:        domain.NodeOnline,
		Engine:        "native",
		FreeBytes:     420 * 1024 * 1024 * 1024,
		TotalBytes:    880 * 1024 * 1024 * 1024,
		ActiveJobs:    1,
		MaxConcurrent: 4,
		RxBps:         12 * 1024 * 1024,
		TxBps:         2 * 1024 * 1024,
		Capabilities:  []string{"http", "https", "torrent", "magnet", "webseed", "sha256"},
		Tags:          []string{"homelab", "storage"},
		SuiteDataRoot: "/srv/suite-data",
		LastSeenAt:    now,
		CreatedAt:     now,
	})
	_ = c.store.UpsertNode(domain.Node{
		ID:            "demo-rpi",
		Name:          "Raspberry Pi (Demo)",
		BaseURL:       "demo://rpi",
		TokenHash:     pairing.SHA256Hex("demo-rpi-token"),
		AgentToken:    "demo-rpi-agent",
		Status:        domain.NodeOnline,
		Engine:        "native",
		FreeBytes:     95 * 1024 * 1024 * 1024,
		TotalBytes:    128 * 1024 * 1024 * 1024,
		ActiveJobs:    0,
		MaxConcurrent: 2,
		Capabilities:  []string{"http", "https", "torrent", "magnet", "webseed", "sha256"},
		Tags:          []string{"arm64", "low-power"},
		LastSeenAt:    now,
		CreatedAt:     now,
	})
	_ = c.store.UpsertRule(domain.Rule{
		ID:            "demo-rule-movies",
		Name:          "Filmes → Inbox do Matinê",
		Priority:      10,
		Enabled:       true,
		MatchCategory: "filme",
		DestType:      domain.DestSuiteInbox,
		SuiteApp:      "matine",
		MaxSeedRatio:  1.5,
		CreatedAt:     now,
	})
	_ = c.store.UpsertRule(domain.Rule{
		ID:            "demo-rule-music",
		Name:          "Álbuns FLAC → Inbox do Vitrola",
		Priority:      20,
		Enabled:       true,
		MatchCategory: "musica",
		DestType:      domain.DestSuiteInbox,
		SuiteApp:      "vitrola",
		MaxSeedRatio:  2.0,
		CreatedAt:     now,
	})
	_ = c.store.UpsertRule(domain.Rule{
		ID:        "demo-rule-books",
		Name:      "Livros EPUB/PDF → Inbox do Lume Books",
		Priority:  30,
		Enabled:   true,
		MatchExt:  ".epub,.mobi",
		DestType:  domain.DestSuiteInbox,
		SuiteApp:  "lume-books",
		CreatedAt: now,
	})
	completedAt := now.Add(-15 * time.Minute)
	_ = c.store.CreateJob(domain.Job{
		ID:              "demo-job-linux-iso",
		SourceType:      domain.SourceTorrent,
		SourceURI:       "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=debian-12-netinst.iso",
		Name:            "debian-12-netinst.iso",
		Category:        "iso",
		PlacementMode:   domain.PlacementFreest,
		AssignedNodeID:  "demo-homelab",
		DestType:        domain.DestSuiteInbox,
		SuiteApp:        "bau-drive",
		State:           domain.JobCompleted,
		Progress:        1.0,
		TotalBytes:      658 * 1024 * 1024,
		DownloadedBytes: 658 * 1024 * 1024,
		UploadedBytes:   987 * 1024 * 1024,
		SeedRatio:       1.5,
		MaxSeedRatio:    1.5,
		SHA256:          "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
		FinalPath:       "/srv/suite-data/arquivoteca/inbox/debian-12-netinst.iso",
		CreatedAt:       now.Add(-25 * time.Minute),
		UpdatedAt:       completedAt,
		CompletedAt:     &completedAt,
	})
}

func randomID(prefix string) string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return prefix + "-" + hex.EncodeToString(b)
}

func shortHash(h string) string {
	if len(h) <= 12 {
		return h
	}
	return h[:12]
}
