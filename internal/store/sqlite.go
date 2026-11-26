package store

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/selfstream-hub/enxame/internal/domain"
	_ "modernc.org/sqlite"
)

// ErrNotFound is returned when a requested record does not exist.
var ErrNotFound = errors.New("record not found")

// Store persists Enxame controller state in a pure-Go (no CGO) SQLite database.
type Store struct {
	path string
	db   *sql.DB
	mu   sync.RWMutex
}

// Open opens (or creates) the SQLite database at path with mode 0600 and runs migrations.
func Open(path string) (*Store, error) {
	if path != ":memory:" && !strings.HasPrefix(path, "file:") {
		dir := filepath.Dir(path)
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return nil, fmt.Errorf("mkdir %s: %w", dir, err)
		}
	}

	dsn := path
	if path != ":memory:" && !strings.Contains(path, "?") {
		dsn = path + "?_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_pragma=foreign_keys(ON)"
	}

	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("open sqlite: %w", err)
	}
	// SQLite works best with a single writer connection in pure-Go mode.
	db.SetMaxOpenConns(1)

	if err := migrate(db); err != nil {
		_ = db.Close()
		return nil, err
	}
	if path != ":memory:" && !strings.HasPrefix(path, "file:") {
		_ = os.Chmod(path, 0o600)
	}

	return &Store{path: path, db: db}, nil
}

// Close closes the underlying database connection.
func (s *Store) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.db.Close()
}

func migrate(db *sql.DB) error {
	const schema = `
CREATE TABLE IF NOT EXISTS nodes (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	base_url TEXT NOT NULL,
	token_hash TEXT NOT NULL,
	agent_token TEXT NOT NULL,
	status TEXT NOT NULL,
	engine TEXT NOT NULL DEFAULT 'native',
	free_bytes INTEGER NOT NULL DEFAULT 0,
	total_bytes INTEGER NOT NULL DEFAULT 0,
	active_jobs INTEGER NOT NULL DEFAULT 0,
	max_concurrent INTEGER NOT NULL DEFAULT 3,
	rx_bps INTEGER NOT NULL DEFAULT 0,
	tx_bps INTEGER NOT NULL DEFAULT 0,
	max_rx_bps INTEGER NOT NULL DEFAULT 0,
	capabilities_json TEXT NOT NULL DEFAULT '[]',
	tags_json TEXT NOT NULL DEFAULT '[]',
	suite_data_root TEXT NOT NULL DEFAULT '',
	last_seen_at TEXT NOT NULL,
	created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
	id TEXT PRIMARY KEY,
	parent_job_id TEXT NOT NULL DEFAULT '',
	source_type TEXT NOT NULL,
	source_uri TEXT NOT NULL,
	torrent_b64 TEXT NOT NULL DEFAULT '',
	name TEXT NOT NULL,
	category TEXT NOT NULL DEFAULT '',
	placement_mode TEXT NOT NULL DEFAULT 'freest',
	target_node_id TEXT NOT NULL DEFAULT '',
	target_node_ids_json TEXT NOT NULL DEFAULT '[]',
	assigned_node_id TEXT NOT NULL DEFAULT '',
	dest_type TEXT NOT NULL DEFAULT 'local',
	dest_target TEXT NOT NULL DEFAULT '',
	dest_subpath TEXT NOT NULL DEFAULT '',
	suite_app TEXT NOT NULL DEFAULT '',
	state TEXT NOT NULL,
	progress REAL NOT NULL DEFAULT 0,
	total_bytes INTEGER NOT NULL DEFAULT 0,
	downloaded_bytes INTEGER NOT NULL DEFAULT 0,
	uploaded_bytes INTEGER NOT NULL DEFAULT 0,
	download_bps INTEGER NOT NULL DEFAULT 0,
	upload_bps INTEGER NOT NULL DEFAULT 0,
	peers INTEGER NOT NULL DEFAULT 0,
	seed_ratio REAL NOT NULL DEFAULT 0,
	max_seed_ratio REAL NOT NULL DEFAULT 0,
	max_down_bps INTEGER NOT NULL DEFAULT 0,
	max_up_bps INTEGER NOT NULL DEFAULT 0,
	estimated_bytes INTEGER NOT NULL DEFAULT 0,
	required_tag TEXT NOT NULL DEFAULT '',
	sha256 TEXT NOT NULL DEFAULT '',
	final_path TEXT NOT NULL DEFAULT '',
	error_msg TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	completed_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_jobs_state ON jobs(state);
CREATE INDEX IF NOT EXISTS idx_jobs_created_at ON jobs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_jobs_parent ON jobs(parent_job_id);

CREATE TABLE IF NOT EXISTS rules (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	priority INTEGER NOT NULL DEFAULT 100,
	enabled INTEGER NOT NULL DEFAULT 1,
	match_category TEXT NOT NULL DEFAULT '',
	match_ext TEXT NOT NULL DEFAULT '',
	match_source_type TEXT NOT NULL DEFAULT '',
	match_regex TEXT NOT NULL DEFAULT '',
	placement_mode TEXT NOT NULL DEFAULT '',
	target_node_id TEXT NOT NULL DEFAULT '',
	dest_type TEXT NOT NULL DEFAULT 'local',
	dest_target TEXT NOT NULL DEFAULT '',
	suite_app TEXT NOT NULL DEFAULT '',
	dest_subpath TEXT NOT NULL DEFAULT '',
	max_seed_ratio REAL NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
	key TEXT PRIMARY KEY,
	value_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS job_events (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	job_id TEXT NOT NULL,
	state TEXT NOT NULL,
	message TEXT NOT NULL,
	created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_job_events_job_id ON job_events(job_id, id DESC);
`
	if _, err := db.Exec(schema); err != nil {
		return fmt.Errorf("migrate sqlite schema: %w", err)
	}
	// Additive column migrations for databases created by older releases.
	// Each is idempotent: the column is only added when missing.
	for _, col := range []struct{ table, name, ddl string }{
		{"jobs", "priority", "INTEGER NOT NULL DEFAULT 0"},
		{"jobs", "requeue_count", "INTEGER NOT NULL DEFAULT 0"},
	} {
		if err := ensureColumn(db, col.table, col.name, col.ddl); err != nil {
			return err
		}
	}
	if _, err := db.Exec(`CREATE INDEX IF NOT EXISTS idx_jobs_queue ON jobs(state, priority DESC, created_at ASC)`); err != nil {
		return fmt.Errorf("migrate sqlite queue index: %w", err)
	}
	return nil
}

// ensureColumn adds table.column with ddl when the column does not exist yet.
func ensureColumn(db *sql.DB, table, column, ddl string) error {
	rows, err := db.Query(`PRAGMA table_info(` + table + `)`)
	if err != nil {
		return fmt.Errorf("inspect %s columns: %w", table, err)
	}
	found := false
	for rows.Next() {
		var (
			cid        int
			name, typ  string
			notNull    int
			dflt       sql.NullString
			primaryKey int
		)
		if err := rows.Scan(&cid, &name, &typ, &notNull, &dflt, &primaryKey); err != nil {
			_ = rows.Close()
			return fmt.Errorf("scan %s columns: %w", table, err)
		}
		if strings.EqualFold(name, column) {
			found = true
		}
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return fmt.Errorf("inspect %s columns: %w", table, err)
	}
	_ = rows.Close()
	if found {
		return nil
	}
	if _, err := db.Exec(`ALTER TABLE ` + table + ` ADD COLUMN ` + column + ` ` + ddl); err != nil {
		return fmt.Errorf("add column %s.%s: %w", table, column, err)
	}
	return nil
}

// jobColumns is the canonical column order consumed by scanJob.
const jobColumns = `id, parent_job_id, source_type, source_uri, torrent_b64, name, category,
	placement_mode, target_node_id, target_node_ids_json, assigned_node_id,
	dest_type, dest_target, dest_subpath, suite_app, state,
	progress, total_bytes, downloaded_bytes, uploaded_bytes, download_bps, upload_bps,
	peers, seed_ratio, max_seed_ratio, max_down_bps, max_up_bps,
	estimated_bytes, required_tag, sha256, final_path, error_msg,
	created_at, updated_at, completed_at, priority, requeue_count`

func formatTime(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	return t.UTC().Format(time.RFC3339Nano)
}

func parseTime(raw string) time.Time {
	if raw == "" {
		return time.Time{}
	}
	if t, err := time.Parse(time.RFC3339Nano, raw); err == nil {
		return t
	}
	t, _ := time.Parse(time.RFC3339, raw)
	return t
}

// UpsertNode inserts or updates a registered node agent.
func (s *Store) UpsertNode(n domain.Node) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	if n.CreatedAt.IsZero() {
		n.CreatedAt = time.Now().UTC()
	}
	if n.LastSeenAt.IsZero() {
		n.LastSeenAt = n.CreatedAt
	}
	if n.MaxConcurrent <= 0 {
		n.MaxConcurrent = 3
	}
	if n.Engine == "" {
		n.Engine = "native"
	}

	capsJSON, _ := json.Marshal(nonNilSlice(n.Capabilities))
	tagsJSON, _ := json.Marshal(nonNilSlice(n.Tags))

	_, err := s.db.Exec(`
		INSERT INTO nodes (
			id, name, base_url, token_hash, agent_token, status, engine,
			free_bytes, total_bytes, active_jobs, max_concurrent, rx_bps, tx_bps, max_rx_bps,
			capabilities_json, tags_json, suite_data_root, last_seen_at, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			name=excluded.name,
			base_url=excluded.base_url,
			token_hash=excluded.token_hash,
			agent_token=excluded.agent_token,
			status=excluded.status,
			engine=excluded.engine,
			free_bytes=excluded.free_bytes,
			total_bytes=excluded.total_bytes,
			active_jobs=excluded.active_jobs,
			max_concurrent=excluded.max_concurrent,
			rx_bps=excluded.rx_bps,
			tx_bps=excluded.tx_bps,
			max_rx_bps=excluded.max_rx_bps,
			capabilities_json=excluded.capabilities_json,
			tags_json=excluded.tags_json,
			suite_data_root=excluded.suite_data_root,
			last_seen_at=excluded.last_seen_at
	`,
		n.ID, n.Name, n.BaseURL, n.TokenHash, n.AgentToken, string(n.Status), n.Engine,
		int64(n.FreeBytes), int64(n.TotalBytes), n.ActiveJobs, n.MaxConcurrent, n.RxBps, n.TxBps, n.MaxRxBps,
		string(capsJSON), string(tagsJSON), n.SuiteDataRoot, formatTime(n.LastSeenAt), formatTime(n.CreatedAt),
	)
	return err
}

// GetNode fetches a single node by ID.
func (s *Store) GetNode(id string) (domain.Node, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	row := s.db.QueryRow(`
		SELECT id, name, base_url, token_hash, agent_token, status, engine,
		       free_bytes, total_bytes, active_jobs, max_concurrent, rx_bps, tx_bps, max_rx_bps,
		       capabilities_json, tags_json, suite_data_root, last_seen_at, created_at
		FROM nodes WHERE id = ?
	`, id)
	n, err := scanNode(row)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.Node{}, ErrNotFound
	}
	return n, err
}

// ListNodes returns all registered nodes ordered by name.
func (s *Store) ListNodes() ([]domain.Node, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	rows, err := s.db.Query(`
		SELECT id, name, base_url, token_hash, agent_token, status, engine,
		       free_bytes, total_bytes, active_jobs, max_concurrent, rx_bps, tx_bps, max_rx_bps,
		       capabilities_json, tags_json, suite_data_root, last_seen_at, created_at
		FROM nodes ORDER BY name ASC, id ASC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]domain.Node, 0)
	for rows.Next() {
		n, err := scanNode(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, n)
	}
	return out, rows.Err()
}

// DeleteNode removes a node by ID.
func (s *Store) DeleteNode(id string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	res, err := s.db.Exec(`DELETE FROM nodes WHERE id = ?`, id)
	if err != nil {
		return false, err
	}
	affected, _ := res.RowsAffected()
	return affected > 0, nil
}

type rowScanner interface {
	Scan(dest ...any) error
}

func scanNode(sc rowScanner) (domain.Node, error) {
	var n domain.Node
	var status, capsJSON, tagsJSON, lastSeen, created string
	var freeB, totalB int64
	if err := sc.Scan(
		&n.ID, &n.Name, &n.BaseURL, &n.TokenHash, &n.AgentToken, &status, &n.Engine,
		&freeB, &totalB, &n.ActiveJobs, &n.MaxConcurrent, &n.RxBps, &n.TxBps, &n.MaxRxBps,
		&capsJSON, &tagsJSON, &n.SuiteDataRoot, &lastSeen, &created,
	); err != nil {
		return domain.Node{}, err
	}
	n.Status = domain.NodeStatus(status)
	if freeB > 0 {
		n.FreeBytes = uint64(freeB)
	}
	if totalB > 0 {
		n.TotalBytes = uint64(totalB)
	}
	_ = json.Unmarshal([]byte(capsJSON), &n.Capabilities)
	_ = json.Unmarshal([]byte(tagsJSON), &n.Tags)
	if n.Capabilities == nil {
		n.Capabilities = []string{}
	}
	if n.Tags == nil {
		n.Tags = []string{}
	}
	n.LastSeenAt = parseTime(lastSeen)
	n.CreatedAt = parseTime(created)
	return n, nil
}

// CreateJob inserts a new job record.
func (s *Store) CreateJob(j domain.Job) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	now := time.Now().UTC()
	if j.CreatedAt.IsZero() {
		j.CreatedAt = now
	}
	if j.UpdatedAt.IsZero() {
		j.UpdatedAt = now
	}
	targetIDsJSON, _ := json.Marshal(nonNilSlice(j.TargetNodeIDs))
	completedStr := ""
	if j.CompletedAt != nil {
		completedStr = formatTime(*j.CompletedAt)
	}

	_, err := s.db.Exec(`
		INSERT INTO jobs (
			id, parent_job_id, source_type, source_uri, torrent_b64, name, category,
			placement_mode, target_node_id, target_node_ids_json, assigned_node_id,
			dest_type, dest_target, dest_subpath, suite_app, state,
			progress, total_bytes, downloaded_bytes, uploaded_bytes, download_bps, upload_bps,
			peers, seed_ratio, max_seed_ratio, max_down_bps, max_up_bps,
			estimated_bytes, required_tag, sha256, final_path, error_msg,
			created_at, updated_at, completed_at, priority, requeue_count
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`,
		j.ID, j.ParentJobID, string(j.SourceType), j.SourceURI, j.TorrentB64, j.Name, j.Category,
		string(j.PlacementMode), j.TargetNodeID, string(targetIDsJSON), j.AssignedNodeID,
		string(j.DestType), j.DestTarget, j.DestSubpath, j.SuiteApp, string(j.State),
		j.Progress, j.TotalBytes, j.DownloadedBytes, j.UploadedBytes, j.DownloadBps, j.UploadBps,
		j.Peers, j.SeedRatio, j.MaxSeedRatio, j.MaxDownBps, j.MaxUpBps,
		int64(j.EstimatedBytes), j.RequiredTag, j.SHA256, j.FinalPath, j.ErrorMsg,
		formatTime(j.CreatedAt), formatTime(j.UpdatedAt), completedStr,
		domain.ClampPriority(j.Priority), j.RequeueCount,
	)
	return err
}

// UpdateJob saves mutations to an existing job.
func (s *Store) UpdateJob(j domain.Job) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	j.UpdatedAt = time.Now().UTC()
	targetIDsJSON, _ := json.Marshal(nonNilSlice(j.TargetNodeIDs))
	completedStr := ""
	if j.CompletedAt != nil {
		completedStr = formatTime(*j.CompletedAt)
	}

	res, err := s.db.Exec(`
		UPDATE jobs SET
			name=?, category=?, placement_mode=?, target_node_id=?, target_node_ids_json=?,
			assigned_node_id=?, dest_type=?, dest_target=?, dest_subpath=?, suite_app=?,
			state=?, progress=?, total_bytes=?, downloaded_bytes=?, uploaded_bytes=?,
			download_bps=?, upload_bps=?, peers=?, seed_ratio=?, max_seed_ratio=?,
			max_down_bps=?, max_up_bps=?, estimated_bytes=?, required_tag=?,
			sha256=?, final_path=?, error_msg=?, updated_at=?, completed_at=?,
			priority=?, requeue_count=?
		WHERE id=?
	`,
		j.Name, j.Category, string(j.PlacementMode), j.TargetNodeID, string(targetIDsJSON),
		j.AssignedNodeID, string(j.DestType), j.DestTarget, j.DestSubpath, j.SuiteApp,
		string(j.State), j.Progress, j.TotalBytes, j.DownloadedBytes, j.UploadedBytes,
		j.DownloadBps, j.UploadBps, j.Peers, j.SeedRatio, j.MaxSeedRatio,
		j.MaxDownBps, j.MaxUpBps, int64(j.EstimatedBytes), j.RequiredTag,
		j.SHA256, j.FinalPath, j.ErrorMsg, formatTime(j.UpdatedAt), completedStr,
		domain.ClampPriority(j.Priority), j.RequeueCount, j.ID,
	)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// GetJob returns a job by ID.
func (s *Store) GetJob(id string) (domain.Job, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	row := s.db.QueryRow(`
		SELECT `+jobColumns+` FROM jobs WHERE id = ?
	`, id)
	j, err := scanJob(row)
	if errors.Is(err, sql.ErrNoRows) {
		return domain.Job{}, ErrNotFound
	}
	return j, err
}

// ListJobs returns jobs newest first, optionally filtered by state or parent_job_id.
func (s *Store) ListJobs(stateFilter string, limit int) ([]domain.Job, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	if limit <= 0 || limit > 500 {
		limit = 200
	}

	var (
		rows *sql.Rows
		err  error
	)
	if stateFilter != "" {
		rows, err = s.db.Query(`
			SELECT `+jobColumns+` FROM jobs WHERE state = ? ORDER BY created_at DESC LIMIT ?
		`, stateFilter, limit)
	} else {
		rows, err = s.db.Query(`
			SELECT `+jobColumns+` FROM jobs ORDER BY created_at DESC LIMIT ?
		`, limit)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]domain.Job, 0)
	for rows.Next() {
		j, err := scanJob(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, j)
	}
	return out, rows.Err()
}

// ListChildJobs returns all fan-out child jobs for parentID.
func (s *Store) ListChildJobs(parentID string) ([]domain.Job, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	rows, err := s.db.Query(`
		SELECT `+jobColumns+` FROM jobs WHERE parent_job_id = ? ORDER BY created_at ASC
	`, parentID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]domain.Job, 0)
	for rows.Next() {
		j, err := scanJob(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, j)
	}
	return out, rows.Err()
}

// DeleteJob removes a job and its events.
func (s *Store) DeleteJob(id string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, _ = s.db.Exec(`DELETE FROM job_events WHERE job_id = ?`, id)
	res, err := s.db.Exec(`DELETE FROM jobs WHERE id = ?`, id)
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

// ListJobsByStates returns jobs in any of states ordered for dispatch
// (priority DESC, created_at ASC). leafOnly drops fan-out parents, which only
// aggregate their children and never execute on a node.
func (s *Store) ListJobsByStates(states []domain.JobState, leafOnly bool) ([]domain.Job, error) {
	if len(states) == 0 {
		return []domain.Job{}, nil
	}
	s.mu.RLock()
	defer s.mu.RUnlock()

	where, args := stateFilterSQL(states, leafOnly)
	rows, err := s.db.Query(`SELECT `+jobColumns+` FROM jobs j WHERE `+where+
		` ORDER BY priority DESC, created_at ASC, id ASC`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]domain.Job, 0)
	for rows.Next() {
		j, err := scanJob(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, j)
	}
	return out, rows.Err()
}

// CountJobsByStates counts jobs in any of states (see ListJobsByStates for leafOnly).
func (s *Store) CountJobsByStates(states []domain.JobState, leafOnly bool) (int, error) {
	if len(states) == 0 {
		return 0, nil
	}
	s.mu.RLock()
	defer s.mu.RUnlock()

	where, args := stateFilterSQL(states, leafOnly)
	var n int
	err := s.db.QueryRow(`SELECT COUNT(*) FROM jobs j WHERE `+where, args...).Scan(&n)
	return n, err
}

func stateFilterSQL(states []domain.JobState, leafOnly bool) (string, []any) {
	marks := make([]string, len(states))
	args := make([]any, len(states))
	for i, st := range states {
		marks[i] = "?"
		args[i] = string(st)
	}
	where := "j.state IN (" + strings.Join(marks, ", ") + ")"
	if leafOnly {
		where += " AND NOT EXISTS (SELECT 1 FROM jobs c WHERE c.parent_job_id = j.id)"
	}
	return where, args
}

func scanJob(sc rowScanner) (domain.Job, error) {
	var j domain.Job
	var sourceType, placementMode, targetIDsJSON, destType, state, created, updated, completed string
	var estimated int64
	if err := sc.Scan(
		&j.ID, &j.ParentJobID, &sourceType, &j.SourceURI, &j.TorrentB64, &j.Name, &j.Category,
		&placementMode, &j.TargetNodeID, &targetIDsJSON, &j.AssignedNodeID,
		&destType, &j.DestTarget, &j.DestSubpath, &j.SuiteApp, &state,
		&j.Progress, &j.TotalBytes, &j.DownloadedBytes, &j.UploadedBytes, &j.DownloadBps, &j.UploadBps,
		&j.Peers, &j.SeedRatio, &j.MaxSeedRatio, &j.MaxDownBps, &j.MaxUpBps,
		&estimated, &j.RequiredTag, &j.SHA256, &j.FinalPath, &j.ErrorMsg,
		&created, &updated, &completed, &j.Priority, &j.RequeueCount,
	); err != nil {
		return domain.Job{}, err
	}
	j.SourceType = domain.SourceType(sourceType)
	j.PlacementMode = domain.PlacementMode(placementMode)
	j.DestType = domain.DestinationType(destType)
	j.State = domain.JobState(state)
	if estimated > 0 {
		j.EstimatedBytes = uint64(estimated)
	}
	_ = json.Unmarshal([]byte(targetIDsJSON), &j.TargetNodeIDs)
	j.CreatedAt = parseTime(created)
	j.UpdatedAt = parseTime(updated)
	if completed != "" {
		t := parseTime(completed)
		j.CompletedAt = &t
	}
	return j, nil
}

// AddJobEvent appends an event row to the job's history.
func (s *Store) AddJobEvent(jobID string, state domain.JobState, message string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, err := s.db.Exec(
		`INSERT INTO job_events (job_id, state, message, created_at) VALUES (?, ?, ?, ?)`,
		jobID, string(state), message, formatTime(time.Now().UTC()),
	)
	return err
}

// ListJobEvents returns events for a job newest first.
func (s *Store) ListJobEvents(jobID string, limit int) ([]domain.JobEvent, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	rows, err := s.db.Query(
		`SELECT id, job_id, state, message, created_at FROM job_events WHERE job_id = ? ORDER BY id DESC LIMIT ?`,
		jobID, limit,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]domain.JobEvent, 0)
	for rows.Next() {
		var e domain.JobEvent
		var stateStr, created string
		if err := rows.Scan(&e.ID, &e.JobID, &stateStr, &e.Message, &created); err != nil {
			return nil, err
		}
		e.State = domain.JobState(stateStr)
		e.CreatedAt = parseTime(created)
		out = append(out, e)
	}
	return out, rows.Err()
}

// UpsertRule inserts or updates a routing rule.
func (s *Store) UpsertRule(r domain.Rule) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if r.CreatedAt.IsZero() {
		r.CreatedAt = time.Now().UTC()
	}
	enabledInt := 0
	if r.Enabled {
		enabledInt = 1
	}
	_, err := s.db.Exec(`
		INSERT INTO rules (
			id, name, priority, enabled, match_category, match_ext, match_source_type, match_regex,
			placement_mode, target_node_id, dest_type, dest_target, suite_app, dest_subpath,
			max_seed_ratio, created_at
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			name=excluded.name,
			priority=excluded.priority,
			enabled=excluded.enabled,
			match_category=excluded.match_category,
			match_ext=excluded.match_ext,
			match_source_type=excluded.match_source_type,
			match_regex=excluded.match_regex,
			placement_mode=excluded.placement_mode,
			target_node_id=excluded.target_node_id,
			dest_type=excluded.dest_type,
			dest_target=excluded.dest_target,
			suite_app=excluded.suite_app,
			dest_subpath=excluded.dest_subpath,
			max_seed_ratio=excluded.max_seed_ratio
	`,
		r.ID, r.Name, r.Priority, enabledInt, r.MatchCategory, r.MatchExt, string(r.MatchSourceType), r.MatchRegex,
		string(r.PlacementMode), r.TargetNodeID, string(r.DestType), r.DestTarget, r.SuiteApp, r.DestSubpath,
		r.MaxSeedRatio, formatTime(r.CreatedAt),
	)
	return err
}

// ListRules returns all rules ordered by priority ASC.
func (s *Store) ListRules() ([]domain.Rule, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	rows, err := s.db.Query(`
		SELECT id, name, priority, enabled, match_category, match_ext, match_source_type, match_regex,
		       placement_mode, target_node_id, dest_type, dest_target, suite_app, dest_subpath,
		       max_seed_ratio, created_at
		FROM rules ORDER BY priority ASC, id ASC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]domain.Rule, 0)
	for rows.Next() {
		var r domain.Rule
		var enabled int
		var srcType, placement, destType, created string
		if err := rows.Scan(
			&r.ID, &r.Name, &r.Priority, &enabled, &r.MatchCategory, &r.MatchExt, &srcType, &r.MatchRegex,
			&placement, &r.TargetNodeID, &destType, &r.DestTarget, &r.SuiteApp, &r.DestSubpath,
			&r.MaxSeedRatio, &created,
		); err != nil {
			return nil, err
		}
		r.Enabled = enabled != 0
		r.MatchSourceType = domain.SourceType(srcType)
		r.PlacementMode = domain.PlacementMode(placement)
		r.DestType = domain.DestinationType(destType)
		r.CreatedAt = parseTime(created)
		out = append(out, r)
	}
	return out, rows.Err()
}

// DeleteRule deletes a routing rule by ID.
func (s *Store) DeleteRule(id string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	res, err := s.db.Exec(`DELETE FROM rules WHERE id = ?`, id)
	if err != nil {
		return false, err
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

// GetSettings loads BandwidthSettings (returning defaults when unset).
func (s *Store) GetSettings() (domain.BandwidthSettings, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	def := domain.DefaultSettings()
	var raw string
	err := s.db.QueryRow(`SELECT value_json FROM settings WHERE key = 'bandwidth'`).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return def, nil
	}
	if err != nil {
		return def, err
	}
	if err := json.Unmarshal([]byte(raw), &def); err != nil {
		return domain.DefaultSettings(), err
	}
	return def, nil
}

// SaveSettings persists BandwidthSettings.
func (s *Store) SaveSettings(cfg domain.BandwidthSettings) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	b, err := json.Marshal(cfg)
	if err != nil {
		return err
	}
	_, err = s.db.Exec(`
		INSERT INTO settings (key, value_json) VALUES ('bandwidth', ?)
		ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json
	`, string(b))
	return err
}

func nonNilSlice(in []string) []string {
	if in == nil {
		return []string{}
	}
	return in
}
