package store_test

import (
	"database/sql"
	"path/filepath"
	"testing"
	"time"

	"github.com/selfstream-hub/enxame/internal/domain"
	"github.com/selfstream-hub/enxame/internal/store"
	_ "modernc.org/sqlite"
)

// legacyJobsDDL is the jobs table as shipped before job priorities existed
// (the schema of the live homelab database at /var/lib/enxame).
const legacyJobsDDL = `
CREATE TABLE jobs (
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
CREATE TABLE settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);`

func TestOpenMigratesLegacyJobsSchema(t *testing.T) {
	path := filepath.Join(t.TempDir(), "legacy.sqlite")
	raw, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatalf("open raw: %v", err)
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if _, err := raw.Exec(legacyJobsDDL); err != nil {
		t.Fatalf("legacy schema: %v", err)
	}
	if _, err := raw.Exec(`INSERT INTO jobs (id, source_type, source_uri, name, state, created_at, updated_at)
		VALUES ('legacy-job', 'http', 'http://x/y.iso', 'y.iso', 'queued', ?, ?)`, now, now); err != nil {
		t.Fatalf("legacy row: %v", err)
	}
	// Settings saved by an older release have no maxActiveJobs key.
	if _, err := raw.Exec(`INSERT INTO settings (key, value_json) VALUES ('bandwidth', '{"globalMaxDownBps":10,"defaultSeedRatio":1}')`); err != nil {
		t.Fatalf("legacy settings: %v", err)
	}
	_ = raw.Close()

	for round := 1; round <= 2; round++ { // second Open proves the migration is idempotent
		st, err := store.Open(path)
		if err != nil {
			t.Fatalf("Open round %d: %v", round, err)
		}
		j, err := st.GetJob("legacy-job")
		if err != nil {
			t.Fatalf("GetJob round %d: %v", round, err)
		}
		if round == 1 {
			if j.Priority != domain.PriorityNormal || j.RequeueCount != 0 {
				t.Fatalf("legacy row should default to priority 0, got %+v", j)
			}
			j.Priority = 5 // clamped on write
			if err := st.UpdateJob(j); err != nil {
				t.Fatalf("UpdateJob: %v", err)
			}
		} else if j.Priority != domain.PriorityHigh {
			t.Fatalf("expected persisted clamped priority 1, got %d", j.Priority)
		}
		queued, err := st.ListJobsByStates([]domain.JobState{domain.JobQueued}, true)
		if err != nil || len(queued) != 1 {
			t.Fatalf("ListJobsByStates: %v err=%v", queued, err)
		}
		cfg, err := st.GetSettings()
		if err != nil || cfg.MaxActiveJobs != 0 || cfg.GlobalMaxDownBps != 10 {
			t.Fatalf("legacy settings: %+v err=%v", cfg, err)
		}
		_ = st.Close()
	}
}

func TestQueueOrderingAndLeafCounting(t *testing.T) {
	st, err := store.Open(filepath.Join(t.TempDir(), "q.sqlite"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer st.Close()
	base := time.Now().UTC().Add(-time.Hour)
	mk := func(id, parent string, state domain.JobState, prio int, age time.Duration) {
		t.Helper()
		if err := st.CreateJob(domain.Job{
			ID: id, ParentJobID: parent, SourceType: domain.SourceHTTP, SourceURI: "http://x/" + id,
			Name: id, State: state, Priority: prio, CreatedAt: base.Add(age), UpdatedAt: base.Add(age),
		}); err != nil {
			t.Fatalf("CreateJob %s: %v", id, err)
		}
	}
	mk("old-normal", "", domain.JobQueued, 0, 0)
	mk("new-high", "", domain.JobQueued, 1, 2*time.Minute)
	mk("old-high", "", domain.JobQueued, 1, time.Minute)
	mk("low", "", domain.JobQueued, -1, -time.Minute)
	mk("parent", "", domain.JobDownloading, 0, 0)
	mk("child", "parent", domain.JobDownloading, 0, 0)
	mk("seeding", "", domain.JobSeeding, 0, 0)

	got, err := st.ListJobsByStates([]domain.JobState{domain.JobQueued}, true)
	if err != nil {
		t.Fatalf("ListJobsByStates: %v", err)
	}
	want := []string{"old-high", "new-high", "old-normal", "low"}
	if len(got) != len(want) {
		t.Fatalf("expected %d queued, got %d", len(want), len(got))
	}
	for i, id := range want {
		if got[i].ID != id {
			t.Fatalf("queue order[%d]: want %s, got %s", i, id, got[i].ID)
		}
	}
	if n, err := st.CountJobsByStates(domain.ActiveJobStates(), true); err != nil || n != 1 {
		t.Fatalf("expected 1 active leaf job (parent and seeding excluded), got %d err=%v", n, err)
	}
	if n, err := st.CountJobsByStates(domain.ActiveJobStates(), false); err != nil || n != 2 {
		t.Fatalf("expected 2 active jobs including parent, got %d err=%v", n, err)
	}
}
