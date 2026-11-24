package store_test

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/selfstream-hub/enxame/internal/domain"
	"github.com/selfstream-hub/enxame/internal/store"
)

func TestSQLiteStoreCRUD(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, "enxame.sqlite")

	st, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}

	// Verify 0600 file permissions
	if info, err := os.Stat(dbPath); err == nil {
		if info.Mode().Perm() != 0o600 {
			t.Fatalf("expected 0600 permissions on sqlite file, got %o", info.Mode().Perm())
		}
	}

	// Nodes
	node := domain.Node{
		ID:            "node-1",
		Name:          "HomeLab",
		BaseURL:       "http://127.0.0.1:4641",
		TokenHash:     "abc123",
		AgentToken:    "tok-secret",
		Status:        domain.NodeOnline,
		Engine:        "native",
		FreeBytes:     100 << 30,
		TotalBytes:    200 << 30,
		MaxConcurrent: 4,
		Capabilities:  []string{"http", "torrent"},
		Tags:          []string{"homelab"},
		SuiteDataRoot: "/srv/suite-data",
	}
	if err := st.UpsertNode(node); err != nil {
		t.Fatalf("upsert node: %v", err)
	}
	gotNode, err := st.GetNode("node-1")
	if err != nil || gotNode.Name != "HomeLab" || gotNode.SuiteDataRoot != "/srv/suite-data" {
		t.Fatalf("get node mismatch: %+v err=%v", gotNode, err)
	}
	nodes, err := st.ListNodes()
	if err != nil || len(nodes) != 1 {
		t.Fatalf("list nodes: %d err=%v", len(nodes), err)
	}

	// Jobs + child jobs + events
	parent := domain.Job{
		ID:            "job-parent",
		SourceType:    domain.SourceHTTP,
		SourceURI:     "http://example.invalid/file.bin",
		Name:          "file.bin",
		PlacementMode: domain.PlacementFanout,
		DestType:      domain.DestLocal,
		State:         domain.JobDownloading,
	}
	child := domain.Job{
		ID:             "job-child-1",
		ParentJobID:    "job-parent",
		SourceType:     domain.SourceHTTP,
		SourceURI:      "http://example.invalid/file.bin",
		Name:           "file.bin",
		PlacementMode:  domain.PlacementManual,
		AssignedNodeID: "node-1",
		DestType:       domain.DestLocal,
		State:          domain.JobDownloading,
	}
	if err := st.CreateJob(parent); err != nil {
		t.Fatalf("create parent job: %v", err)
	}
	if err := st.CreateJob(child); err != nil {
		t.Fatalf("create child job: %v", err)
	}
	now := time.Now().UTC()
	child.State = domain.JobCompleted
	child.Progress = 1.0
	child.SHA256 = "deadbeef"
	child.CompletedAt = &now
	if err := st.UpdateJob(child); err != nil {
		t.Fatalf("update child job: %v", err)
	}
	if err := st.AddJobEvent("job-child-1", domain.JobCompleted, "done"); err != nil {
		t.Fatalf("add event: %v", err)
	}
	events, err := st.ListJobEvents("job-child-1", 10)
	if err != nil || len(events) != 1 || events[0].Message != "done" {
		t.Fatalf("list events: %+v err=%v", events, err)
	}
	children, err := st.ListChildJobs("job-parent")
	if err != nil || len(children) != 1 || children[0].SHA256 != "deadbeef" {
		t.Fatalf("list children: %+v err=%v", children, err)
	}
	completedJobs, err := st.ListJobs(string(domain.JobCompleted), 50)
	if err != nil || len(completedJobs) != 1 {
		t.Fatalf("filter completed jobs: %d err=%v", len(completedJobs), err)
	}

	// Rules
	rule := domain.Rule{
		ID:            "rule-1",
		Name:          "Movies",
		Priority:      10,
		Enabled:       true,
		MatchCategory: "filme",
		DestType:      domain.DestSuiteInbox,
		SuiteApp:      "matine",
	}
	if err := st.UpsertRule(rule); err != nil {
		t.Fatalf("upsert rule: %v", err)
	}
	rules, err := st.ListRules()
	if err != nil || len(rules) != 1 || rules[0].SuiteApp != "matine" {
		t.Fatalf("list rules: %+v err=%v", rules, err)
	}

	// Settings
	cfg, err := st.GetSettings()
	if err != nil || cfg.DefaultSeedRatio != 1.0 {
		t.Fatalf("default settings: %+v err=%v", cfg, err)
	}
	cfg.GlobalMaxDownBps = 999999
	if err := st.SaveSettings(cfg); err != nil {
		t.Fatalf("save settings: %v", err)
	}
	_ = st.Close()

	// Reopen and verify persistence
	st2, err := store.Open(dbPath)
	if err != nil {
		t.Fatalf("reopen sqlite: %v", err)
	}
	defer st2.Close()

	cfg2, err := st2.GetSettings()
	if err != nil || cfg2.GlobalMaxDownBps != 999999 {
		t.Fatalf("persisted settings mismatch: %+v err=%v", cfg2, err)
	}
	if ok, err := st2.DeleteJob("job-child-1"); err != nil || !ok {
		t.Fatalf("delete job: ok=%v err=%v", ok, err)
	}
	if _, err := st2.GetJob("job-child-1"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("expected ErrNotFound after delete, got %v", err)
	}
	if ok, err := st2.DeleteRule("rule-1"); err != nil || !ok {
		t.Fatalf("delete rule: ok=%v err=%v", ok, err)
	}
	if ok, err := st2.DeleteNode("node-1"); err != nil || !ok {
		t.Fatalf("delete node: ok=%v err=%v", ok, err)
	}
}
