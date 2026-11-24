package domain_test

import (
	"errors"
	"path/filepath"
	"testing"
	"time"

	"github.com/selfstream-hub/enxame/internal/domain"
)

func TestSelectNodesPlacement(t *testing.T) {
	nodes := []domain.Node{
		{
			ID:            "homelab",
			Name:          "HomeLab",
			Status:        domain.NodeOnline,
			FreeBytes:     400 << 30,
			TotalBytes:    800 << 30,
			ActiveJobs:    2,
			MaxConcurrent: 4,
			RxBps:         20 << 20,
			MaxRxBps:      100 << 20,
			Tags:          []string{"homelab", "storage"},
		},
		{
			ID:            "rpi",
			Name:          "Raspberry Pi",
			Status:        domain.NodeOnline,
			FreeBytes:     100 << 30,
			TotalBytes:    128 << 30,
			ActiveJobs:    0,
			MaxConcurrent: 2,
			RxBps:         0,
			MaxRxBps:      50 << 20,
			Tags:          []string{"arm64", "low-power"},
		},
		{
			ID:            "mac-offline",
			Name:          "Mac",
			Status:        domain.NodeOffline,
			FreeBytes:     500 << 30,
			TotalBytes:    1000 << 30,
			ActiveJobs:    0,
			MaxConcurrent: 4,
		},
	}

	// 1. Freest chooses rpi (0/2 active jobs, 78% free disk, 0 rx usage) over busier homelab
	sel, err := domain.SelectNodes(domain.PlacementRequest{Mode: domain.PlacementFreest}, nodes)
	if err != nil {
		t.Fatalf("freest error: %v", err)
	}
	if len(sel) != 1 || sel[0].ID != "rpi" {
		t.Fatalf("expected rpi as freest, got %+v", sel)
	}

	// 2. Freest with large estimated size skips rpi (100GB) and picks homelab (400GB)
	sel, err = domain.SelectNodes(domain.PlacementRequest{
		Mode:           domain.PlacementFreest,
		EstimatedBytes: 200 << 30,
		SafetyMarginB:  1 << 30,
	}, nodes)
	if err != nil {
		t.Fatalf("freest large disk error: %v", err)
	}
	if sel[0].ID != "homelab" {
		t.Fatalf("expected homelab for 200GB job, got %s", sel[0].ID)
	}

	// 3. Tag filter selects homelab
	sel, err = domain.SelectNodes(domain.PlacementRequest{
		Mode:        domain.PlacementFreest,
		RequiredTag: "storage",
	}, nodes)
	if err != nil || sel[0].ID != "homelab" {
		t.Fatalf("expected homelab for storage tag, got %+v err=%v", sel, err)
	}

	// 4. Manual placement: online succeeds, offline fails, unknown fails
	sel, err = domain.SelectNodes(domain.PlacementRequest{Mode: domain.PlacementManual, TargetNodeID: "homelab"}, nodes)
	if err != nil || sel[0].ID != "homelab" {
		t.Fatalf("manual online failed: %v", err)
	}
	_, err = domain.SelectNodes(domain.PlacementRequest{Mode: domain.PlacementManual, TargetNodeID: "mac-offline"}, nodes)
	if !errors.Is(err, domain.ErrTargetNodeOffline) {
		t.Fatalf("expected ErrTargetNodeOffline, got %v", err)
	}
	_, err = domain.SelectNodes(domain.PlacementRequest{Mode: domain.PlacementManual, TargetNodeID: "missing"}, nodes)
	if !errors.Is(err, domain.ErrTargetNodeNotFound) {
		t.Fatalf("expected ErrTargetNodeNotFound, got %v", err)
	}

	// 5. Fan-out selects all online nodes
	sel, err = domain.SelectNodes(domain.PlacementRequest{Mode: domain.PlacementFanout}, nodes)
	if err != nil || len(sel) != 2 {
		t.Fatalf("expected 2 online nodes for fanout, got %d err=%v", len(sel), err)
	}

	// 6. Fan-out with subset targetNodeIds
	sel, err = domain.SelectNodes(domain.PlacementRequest{
		Mode:          domain.PlacementFanout,
		TargetNodeIDs: []string{"homelab", "mac-offline"},
	}, nodes)
	if err != nil || len(sel) != 1 || sel[0].ID != "homelab" {
		t.Fatalf("expected only online homelab in subset fanout, got %+v err=%v", sel, err)
	}

	// 7. No eligible node when all full
	full := []domain.Node{{ID: "n1", Status: domain.NodeOnline, ActiveJobs: 2, MaxConcurrent: 2}}
	if _, err := domain.SelectNodes(domain.PlacementRequest{Mode: domain.PlacementFreest}, full); !errors.Is(err, domain.ErrNoEligibleNode) {
		t.Fatalf("expected ErrNoEligibleNode, got %v", err)
	}
}

func TestEvaluateRules(t *testing.T) {
	rules := []domain.Rule{
		{
			ID:            "r-disabled",
			Name:          "Disabled",
			Priority:      1,
			Enabled:       false,
			MatchCategory: "filme",
			DestType:      domain.DestLocal,
		},
		{
			ID:            "r-movies",
			Name:          "Filmes -> Matine",
			Priority:      10,
			Enabled:       true,
			MatchCategory: "filme",
			DestType:      domain.DestSuiteInbox,
			SuiteApp:      "matine",
			MaxSeedRatio:  1.5,
		},
		{
			ID:       "r-epub",
			Name:     "EPUB -> Lume Books",
			Priority: 20,
			Enabled:  true,
			MatchExt: ".epub, .mobi",
			DestType: domain.DestSuiteInbox,
			SuiteApp: "lume-books",
		},
		{
			ID:              "r-regex",
			Name:            "Ubuntu ISO -> Bau Drive",
			Priority:        30,
			Enabled:         true,
			MatchSourceType: domain.SourceTorrent,
			MatchRegex:      `(?i)ubuntu.*\.iso`,
			DestType:        domain.DestSuiteInbox,
			SuiteApp:        "bau-drive",
			DestSubpath:     "isos",
		},
	}

	res := domain.EvaluateRules(domain.RuleMatchInput{Name: "Dune.mkv", Category: "FILME"}, rules)
	if !res.Matched || res.SuiteApp != "matine" || res.MaxSeedRatio != 1.5 {
		t.Fatalf("unexpected movie rule resolution: %+v", res)
	}

	res = domain.EvaluateRules(domain.RuleMatchInput{
		Name:      "foundation.epub",
		SourceURI: "https://example.com/books/foundation.epub",
	}, rules)
	if !res.Matched || res.SuiteApp != "lume-books" {
		t.Fatalf("unexpected epub rule resolution: %+v", res)
	}

	res = domain.EvaluateRules(domain.RuleMatchInput{
		Name:       "ubuntu-24.04-desktop.iso",
		SourceType: domain.SourceTorrent,
	}, rules)
	if !res.Matched || res.SuiteApp != "bau-drive" || res.DestSubpath != "isos" {
		t.Fatalf("unexpected regex rule resolution: %+v", res)
	}

	res = domain.EvaluateRules(domain.RuleMatchInput{Name: "random.bin", SourceType: domain.SourceHTTP}, rules)
	if res.Matched {
		t.Fatalf("expected no match, got %+v", res)
	}
}

func TestScheduleAndSeedRatio(t *testing.T) {
	cfg := domain.BandwidthSettings{
		GlobalMaxDownBps: 20_000_000,
		GlobalMaxUpBps:   5_000_000,
		ScheduleEnabled:  true,
		ScheduleStart:    "22:00",
		ScheduleEnd:      "07:00",
		ScheduleDownBps:  50_000_000,
		ScheduleUpBps:    10_000_000,
	}

	// Inside overnight window (23:30)
	down, up := domain.EffectiveBandwidthLimits(cfg, 0, 0, time.Date(2026, 1, 1, 23, 30, 0, 0, time.UTC))
	if down != 50_000_000 || up != 10_000_000 {
		t.Fatalf("expected overnight limits 50M/10M, got %d/%d", down, up)
	}
	// Inside overnight window after midnight (03:15), with stricter per-job cap
	down, up = domain.EffectiveBandwidthLimits(cfg, 12_000_000, 0, time.Date(2026, 1, 1, 3, 15, 0, 0, time.UTC))
	if down != 12_000_000 || up != 10_000_000 {
		t.Fatalf("expected stricter job cap 12M/10M, got %d/%d", down, up)
	}
	// Outside overnight window (14:00)
	down, up = domain.EffectiveBandwidthLimits(cfg, 0, 0, time.Date(2026, 1, 1, 14, 0, 0, 0, time.UTC))
	if down != 20_000_000 || up != 5_000_000 {
		t.Fatalf("expected global limits 20M/5M, got %d/%d", down, up)
	}

	if !domain.ShouldStopSeeding(1000, 0, 0) {
		t.Fatal("maxRatio=0 should stop seeding immediately")
	}
	if domain.ShouldStopSeeding(1000, 500, 1.0) {
		t.Fatal("ratio 0.5 < 1.0 should keep seeding")
	}
	if !domain.ShouldStopSeeding(1000, 1500, 1.5) {
		t.Fatal("ratio 1.5 >= 1.5 should stop seeding")
	}
}

func TestSuiteInboxAndSafeJoin(t *testing.T) {
	root := "/srv/suite-data"
	cases := map[string]string{
		"vitrola":    filepath.Join(root, "discoteca", "inbox"),
		"matine":     filepath.Join(root, "cinemateca", "inbox"),
		"lume-books": filepath.Join(root, "biblioteca", "inbox"),
		"bau-drive":  filepath.Join(root, "arquivoteca", "inbox"),
	}
	for app, want := range cases {
		got, err := domain.ResolveSuiteInboxPath(root, app, "")
		if err != nil || got != want {
			t.Fatalf("app=%s got=%q err=%v want=%q", app, got, err, want)
		}
	}

	got, err := domain.ResolveSuiteInboxPath(root, "matine", "sci-fi")
	if err != nil || got != filepath.Join(root, "cinemateca", "inbox", "sci-fi") {
		t.Fatalf("unexpected subpath: %q err=%v", got, err)
	}

	// Path traversal attempts must be rejected
	for _, bad := range []string{"../filmes", "../../etc/passwd", "/etc/passwd", "ok/../../escape", "bad\x00name"} {
		if _, err := domain.ResolveSuiteInboxPath(root, "matine", bad); !errors.Is(err, domain.ErrPathTraversal) {
			t.Fatalf("expected ErrPathTraversal for %q, got %v", bad, err)
		}
	}
	if _, err := domain.ResolveSuiteInboxPath("", "matine", ""); err == nil {
		t.Fatal("expected error for empty SUITE_DATA_ROOT")
	}
	if _, err := domain.ResolveSuiteInboxPath(root, "unknown-app", ""); err == nil {
		t.Fatal("expected error for unknown suite app")
	}
}
