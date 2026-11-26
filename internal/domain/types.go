package domain

import "time"

// SourceType identifies the protocol/origin of a download job.
type SourceType string

const (
	SourceHTTP    SourceType = "http"
	SourceMagnet  SourceType = "magnet"
	SourceTorrent SourceType = "torrent"
	SourceYTDLP   SourceType = "ytdlp"
)

// PlacementMode controls how the controller chooses one or more nodes for a job.
type PlacementMode string

const (
	PlacementManual PlacementMode = "manual"
	PlacementFreest PlacementMode = "freest"
	PlacementFanout PlacementMode = "fanout"
)

// DestinationType defines where completed artifacts are saved or delivered.
type DestinationType string

const (
	DestLocal      DestinationType = "local"
	DestNode       DestinationType = "node"
	DestMount      DestinationType = "mount"
	DestRclone     DestinationType = "rclone"
	DestSuiteInbox DestinationType = "suite_inbox"
)

// JobState tracks the lifecycle state of a download job.
type JobState string

const (
	JobQueued       JobState = "queued"
	JobDispatching  JobState = "dispatching"
	JobDownloading  JobState = "downloading"
	JobSeeding      JobState = "seeding"
	JobTransferring JobState = "transferring"
	JobVerifying    JobState = "verifying"
	JobCompleted    JobState = "completed"
	JobPaused       JobState = "paused"
	JobFailed       JobState = "failed"
	JobCancelled    JobState = "cancelled"
)

// IsTerminal reports whether the job has reached a final state.
func (s JobState) IsTerminal() bool {
	return s == JobCompleted || s == JobFailed || s == JobCancelled
}

// IsActive reports whether the job occupies one of the controller's
// simultaneous-download slots (BandwidthSettings.MaxActiveJobs). Seeding,
// paused, queued and terminal jobs do not count: a seeding torrent has already
// finished downloading and only uploads, so it never blocks the queue.
func (s JobState) IsActive() bool {
	switch s {
	case JobDispatching, JobDownloading, JobTransferring, JobVerifying:
		return true
	}
	return false
}

// ActiveJobStates lists the states counted by JobState.IsActive.
func ActiveJobStates() []JobState {
	return []JobState{JobDispatching, JobDownloading, JobTransferring, JobVerifying}
}

// Job priorities, qBittorrent/JDownloader style. Higher values dispatch first.
const (
	PriorityLow    = -1
	PriorityNormal = 0
	PriorityHigh   = 1
)

// ClampPriority forces any value into [PriorityLow, PriorityHigh].
func ClampPriority(p int) int {
	if p > PriorityHigh {
		return PriorityHigh
	}
	if p < PriorityLow {
		return PriorityLow
	}
	return p
}

// PriorityLabel returns the pt-BR label used in job events.
func PriorityLabel(p int) string {
	switch ClampPriority(p) {
	case PriorityHigh:
		return "alta"
	case PriorityLow:
		return "baixa"
	default:
		return "normal"
	}
}

// NodeStatus represents the observed availability of a mesh node agent.
type NodeStatus string

const (
	NodeOnline  NodeStatus = "online"
	NodeOffline NodeStatus = "offline"
	NodeDrained NodeStatus = "drained"
)

// Node describes a paired enxame-node agent on the Tailscale/Headscale mesh.
type Node struct {
	ID            string     `json:"id"`
	Name          string     `json:"name"`
	BaseURL       string     `json:"baseUrl"`
	TokenHash     string     `json:"-"` // SHA-256 of heartbeat token (node -> controller)
	AgentToken    string     `json:"-"` // Per-node Bearer token (controller -> node), never serialized publicly
	Status        NodeStatus `json:"status"`
	Engine        string     `json:"engine"`
	FreeBytes     uint64     `json:"freeBytes"`
	TotalBytes    uint64     `json:"totalBytes"`
	ActiveJobs    int        `json:"activeJobs"`
	MaxConcurrent int        `json:"maxConcurrent"`
	RxBps         int64      `json:"rxBps"`
	TxBps         int64      `json:"txBps"`
	MaxRxBps      int64      `json:"maxRxBps"`
	Capabilities  []string   `json:"capabilities"`
	Tags          []string   `json:"tags"`
	SuiteDataRoot string     `json:"suiteDataRoot,omitempty"`
	LastSeenAt    time.Time  `json:"lastSeenAt"`
	CreatedAt     time.Time  `json:"createdAt"`
}

// NodeCapacity is reported by enxame-node agents on status/heartbeat calls.
type NodeCapacity struct {
	NodeID        string   `json:"nodeId,omitempty"`
	Name          string   `json:"name"`
	Engine        string   `json:"engine"`
	FreeBytes     uint64   `json:"freeBytes"`
	TotalBytes    uint64   `json:"totalBytes"`
	ActiveJobs    int      `json:"activeJobs"`
	MaxConcurrent int      `json:"maxConcurrent"`
	RxBps         int64    `json:"rxBps"`
	TxBps         int64    `json:"txBps"`
	MaxRxBps      int64    `json:"maxRxBps"`
	Capabilities  []string `json:"capabilities"`
	Tags          []string `json:"tags"`
	SuiteDataRoot string   `json:"suiteDataRoot,omitempty"`
	Version       string   `json:"version"`
}

// Job represents a download request tracked by the controller.
type Job struct {
	ID              string          `json:"id"`
	ParentJobID     string          `json:"parentJobId,omitempty"`
	SourceType      SourceType      `json:"sourceType"`
	SourceURI       string          `json:"sourceUri"`
	TorrentB64      string          `json:"torrentB64,omitempty"`
	Name            string          `json:"name"`
	Category        string          `json:"category,omitempty"`
	Priority        int             `json:"priority"` // 1 = alta, 0 = normal, -1 = baixa
	PlacementMode   PlacementMode   `json:"placementMode"`
	TargetNodeID    string          `json:"targetNodeId,omitempty"`
	TargetNodeIDs   []string        `json:"targetNodeIds,omitempty"`
	AssignedNodeID  string          `json:"assignedNodeId,omitempty"`
	DestType        DestinationType `json:"destType"`
	DestTarget      string          `json:"destTarget,omitempty"`
	DestSubpath     string          `json:"destSubpath,omitempty"`
	SuiteApp        string          `json:"suiteApp,omitempty"`
	State           JobState        `json:"state"`
	Progress        float64         `json:"progress"`
	TotalBytes      int64           `json:"totalBytes"`
	DownloadedBytes int64           `json:"downloadedBytes"`
	UploadedBytes   int64           `json:"uploadedBytes"`
	DownloadBps     int64           `json:"downloadBps"`
	UploadBps       int64           `json:"uploadBps"`
	Peers           int             `json:"peers"`
	SeedRatio       float64         `json:"seedRatio"`
	MaxSeedRatio    float64         `json:"maxSeedRatio"`
	MaxDownBps      int64           `json:"maxDownBps"`
	MaxUpBps        int64           `json:"maxUpBps"`
	EstimatedBytes  uint64          `json:"estimatedBytes,omitempty"`
	RequiredTag     string          `json:"requiredTag,omitempty"`
	SHA256          string          `json:"sha256,omitempty"`
	FinalPath       string          `json:"finalPath,omitempty"`
	ErrorMsg        string          `json:"errorMsg,omitempty"`
	// RequeueCount counts automatic requeues after a node lost the task
	// (e.g. agent restart). Internal bookkeeping, not part of the public API.
	RequeueCount int        `json:"-"`
	CreatedAt    time.Time  `json:"createdAt"`
	UpdatedAt    time.Time  `json:"updatedAt"`
	CompletedAt  *time.Time `json:"completedAt,omitempty"`
}

// Rule maps incoming jobs to placement and destination policies.
type Rule struct {
	ID              string          `json:"id"`
	Name            string          `json:"name"`
	Priority        int             `json:"priority"`
	Enabled         bool            `json:"enabled"`
	MatchCategory   string          `json:"matchCategory,omitempty"`
	MatchExt        string          `json:"matchExt,omitempty"`
	MatchSourceType SourceType      `json:"matchSourceType,omitempty"`
	MatchRegex      string          `json:"matchRegex,omitempty"`
	PlacementMode   PlacementMode   `json:"placementMode,omitempty"`
	TargetNodeID    string          `json:"targetNodeId,omitempty"`
	DestType        DestinationType `json:"destType"`
	DestTarget      string          `json:"destTarget,omitempty"`
	SuiteApp        string          `json:"suiteApp,omitempty"`
	DestSubpath     string          `json:"destSubpath,omitempty"`
	MaxSeedRatio    float64         `json:"maxSeedRatio,omitempty"`
	CreatedAt       time.Time       `json:"createdAt"`
}

// BandwidthSettings configures global throttling, time-of-day schedules,
// seeding limits, and temporary file cleanup.
type BandwidthSettings struct {
	GlobalMaxDownBps  int64   `json:"globalMaxDownBps"`
	GlobalMaxUpBps    int64   `json:"globalMaxUpBps"`
	ScheduleEnabled   bool    `json:"scheduleEnabled"`
	ScheduleStart     string  `json:"scheduleStart"` // "HH:MM" local/UTC
	ScheduleEnd       string  `json:"scheduleEnd"`   // "HH:MM"
	ScheduleDownBps   int64   `json:"scheduleDownBps"`
	ScheduleUpBps     int64   `json:"scheduleUpBps"`
	DefaultSeedRatio  float64 `json:"defaultSeedRatio"`
	TempCleanupHours  int     `json:"tempCleanupHours"`
	DefaultDestType   string  `json:"defaultDestType"`
	DefaultSuiteRoot  string  `json:"defaultSuiteRoot,omitempty"`
	DiskSafetyMarginB uint64  `json:"diskSafetyMarginBytes"`
	// MaxActiveJobs caps simultaneous downloads across the mesh (see
	// JobState.IsActive). 0 = sem limite (default, preserves legacy behaviour).
	MaxActiveJobs int `json:"maxActiveJobs"`
}

// MaxActiveJobsLimit is the highest accepted BandwidthSettings.MaxActiveJobs.
const MaxActiveJobsLimit = 50

// DefaultSettings returns conservative, clean default settings.
func DefaultSettings() BandwidthSettings {
	return BandwidthSettings{
		GlobalMaxDownBps:  0,
		GlobalMaxUpBps:    0,
		ScheduleEnabled:   false,
		ScheduleStart:     "08:00",
		ScheduleEnd:       "23:00",
		ScheduleDownBps:   5 * 1024 * 1024, // 5 MB/s daytime example
		ScheduleUpBps:     1 * 1024 * 1024, // 1 MB/s daytime example
		DefaultSeedRatio:  1.0,
		TempCleanupHours:  24,
		DefaultDestType:   string(DestLocal),
		DiskSafetyMarginB: 256 * 1024 * 1024, // 256 MiB safety margin
	}
}

// AgentTaskRequest is sent by enxame-server to enxame-node to start a job.
type AgentTaskRequest struct {
	JobID           string          `json:"jobId"`
	SourceType      SourceType      `json:"sourceType"`
	SourceURI       string          `json:"sourceUri"`
	TorrentB64      string          `json:"torrentB64,omitempty"`
	Name            string          `json:"name"`
	DestType        DestinationType `json:"destType"`
	DestTarget      string          `json:"destTarget,omitempty"`
	DestSubpath     string          `json:"destSubpath,omitempty"`
	SuiteApp        string          `json:"suiteApp,omitempty"`
	TargetNodeURL   string          `json:"targetNodeUrl,omitempty"`
	TargetNodeToken string          `json:"targetNodeToken,omitempty"`
	MaxDownBps      int64           `json:"maxDownBps"`
	MaxUpBps        int64           `json:"maxUpBps"`
	MaxSeedRatio    float64         `json:"maxSeedRatio"`
	CallbackURL     string          `json:"callbackUrl,omitempty"`
	CallbackToken   string          `json:"callbackToken,omitempty"`
}

// AgentTaskProgress is reported by enxame-node back to enxame-server.
type AgentTaskProgress struct {
	JobID           string   `json:"jobId"`
	State           JobState `json:"state"`
	Name            string   `json:"name,omitempty"`
	Progress        float64  `json:"progress"`
	TotalBytes      int64    `json:"totalBytes"`
	DownloadedBytes int64    `json:"downloadedBytes"`
	UploadedBytes   int64    `json:"uploadedBytes"`
	DownloadBps     int64    `json:"downloadBps"`
	UploadBps       int64    `json:"uploadBps"`
	Peers           int      `json:"peers"`
	SeedRatio       float64  `json:"seedRatio"`
	SHA256          string   `json:"sha256,omitempty"`
	FinalPath       string   `json:"finalPath,omitempty"`
	ErrorMsg        string   `json:"errorMsg,omitempty"`
}

// JobEvent records a job history transition in SQLite.
type JobEvent struct {
	ID        int64     `json:"id"`
	JobID     string    `json:"jobId"`
	State     JobState  `json:"state"`
	Message   string    `json:"message"`
	CreatedAt time.Time `json:"createdAt"`
}

// SSEEvent is broadcast to connected web/mobile clients over /v1/events/stream.
type SSEEvent struct {
	Type      string    `json:"type"`
	Payload   any       `json:"payload"`
	Timestamp time.Time `json:"timestamp"`
}
