package domain_test

import (
	"errors"
	"testing"
	"time"

	"github.com/selfstream-hub/enxame/internal/domain"
)

func TestNodeScoringEdgeCases(t *testing.T) {
	// Nodes without explicit total bytes but with free bytes exercise the fallback branches.
	nodes := []domain.Node{
		{ID: "a", Name: "a", Status: domain.NodeOnline, FreeBytes: 10 << 30, MaxConcurrent: 4, ActiveJobs: 4},
		{ID: "b", Name: "b", Status: domain.NodeOnline, FreeBytes: 500 << 30, MaxConcurrent: 2, ActiveJobs: 0},
		{ID: "c", Name: "c", Status: domain.NodeOnline, FreeBytes: 1 << 30, TotalBytes: 2 << 30, MaxConcurrent: 2, MaxRxBps: 10 << 20, RxBps: 20 << 20},
		{ID: "d", Name: "d", Status: domain.NodeOffline, FreeBytes: 900 << 30},
	}
	ranked := domain.RankNodes(domain.PlacementRequest{}, nodes)
	if len(ranked) == 0 {
		t.Fatal("expected at least one eligible node")
	}
	if ranked[0].Node.ID != "b" {
		t.Fatalf("expected freest node b to rank first, got %s", ranked[0].Node.ID)
	}
	for _, r := range ranked {
		if r.Node.Status != domain.NodeOnline {
			t.Fatalf("offline node leaked into ranking: %s", r.Node.ID)
		}
		if r.Node.ID == "a" {
			t.Fatalf("node at max concurrency must be excluded")
		}
	}

	// Required tag filter with no match -> no eligible node.
	if _, err := domain.SelectNodes(domain.PlacementRequest{Mode: domain.PlacementFreest, RequiredTag: "nvme"}, nodes); !errors.Is(err, domain.ErrNoEligibleNode) {
		t.Fatalf("expected ErrNoEligibleNode for unmatched tag, got %v", err)
	}

	// Disk safety: an estimate larger than free space must exclude the node.
	tagged := []domain.Node{{ID: "e", Name: "e", Status: domain.NodeOnline, FreeBytes: 1 << 20, TotalBytes: 1 << 30, Tags: []string{"small"}}}
	if _, err := domain.SelectNodes(domain.PlacementRequest{
		Mode: domain.PlacementFreest, RequiredTag: "SMALL", EstimatedBytes: 10 << 20,
	}, tagged); !errors.Is(err, domain.ErrNoEligibleNode) {
		t.Fatalf("expected disk-aware rejection, got %v", err)
	}
	// No telemetry (free == 0 and total == 0) must still be placeable.
	blind := []domain.Node{{ID: "f", Name: "f", Status: domain.NodeOnline}}
	if got, err := domain.SelectNodes(domain.PlacementRequest{Mode: domain.PlacementFreest, EstimatedBytes: 1 << 40}, blind); err != nil || got[0].ID != "f" {
		t.Fatalf("expected placement despite missing disk telemetry: %+v err=%v", got, err)
	}

	// Fan-out filtered by explicit ids + tag.
	fan := domain.SelectNodes
	if _, err := fan(domain.PlacementRequest{
		Mode: domain.PlacementFanout, TargetNodeIDs: []string{"a", "b", "c"}, RequiredTag: "none",
	}, nodes); !errors.Is(err, domain.ErrNoEligibleNode) {
		t.Fatalf("expected ErrNoEligibleNode for unknown tag, got %v", err)
	}
	out, err := fan(domain.PlacementRequest{Mode: domain.PlacementFanout, TargetNodeID: "b"}, nodes)
	if err != nil || len(out) != 1 || out[0].ID != "b" {
		t.Fatalf("expected single target fan-out, got %+v err=%v", out, err)
	}
	if _, err := fan(domain.PlacementRequest{Mode: "bogus"}, nodes); err == nil {
		t.Fatal("expected error for unsupported placement mode")
	}
	if _, err := fan(domain.PlacementRequest{Mode: domain.PlacementManual, TargetNodeID: "missing"}, nodes); !errors.Is(err, domain.ErrTargetNodeNotFound) {
		t.Fatalf("expected ErrTargetNodeNotFound, got %v", err)
	}
	if _, err := fan(domain.PlacementRequest{Mode: domain.PlacementManual, TargetNodeID: "d"}, nodes); !errors.Is(err, domain.ErrTargetNodeOffline) {
		t.Fatalf("expected ErrTargetNodeOffline, got %v", err)
	}
}

func TestRuleMatchingByExtensionAndSource(t *testing.T) {
	rules := []domain.Rule{
		{ID: "r-disabled", Name: "off", Enabled: false, MatchCategory: "filme", DestType: domain.DestLocal},
		{ID: "r-ext", Name: "epub", Priority: 1, Enabled: true, MatchExt: ".EPUB, .pdf", DestType: domain.DestSuiteInbox, SuiteApp: "lume-books"},
		{ID: "r-src", Name: "torrents", Priority: 2, Enabled: true, MatchSourceType: domain.SourceTorrent, DestType: domain.DestMount, DestTarget: "/mnt/nas"},
		{ID: "r-regex", Name: "regex", Priority: 3, Enabled: true, MatchRegex: "(?i)solaris", DestType: domain.DestNode, DestTarget: "n1"},
		{ID: "r-badre", Name: "badre", Priority: 0, Enabled: true, MatchRegex: "([", DestType: domain.DestLocal},
	}

	// Extension detected from the source URI path (Name has no extension).
	res := domain.EvaluateRules(domain.RuleMatchInput{
		Name: "book-download", SourceURI: "https://cdn.example/books/dune.epub", SourceType: domain.SourceHTTP,
	}, rules)
	if !res.Matched || res.RuleID != "r-ext" || res.SuiteApp != "lume-books" {
		t.Fatalf("expected epub rule to match via source URI, got %+v", res)
	}

	// Source type match.
	res = domain.EvaluateRules(domain.RuleMatchInput{Name: "x.iso", SourceType: domain.SourceTorrent}, rules)
	if !res.Matched || res.RuleID != "r-src" || res.DestType != domain.DestMount {
		t.Fatalf("expected torrent source rule, got %+v", res)
	}

	// Regex match on name; earlier malformed regex rule must be skipped safely.
	res = domain.EvaluateRules(domain.RuleMatchInput{Name: "Solaris.1972.1080p.mkv", SourceType: domain.SourceHTTP}, rules)
	if !res.Matched || res.RuleID != "r-regex" {
		t.Fatalf("expected regex rule, got %+v", res)
	}

	// No criterion at all -> never matches.
	res = domain.EvaluateRules(domain.RuleMatchInput{Name: "plain.bin", SourceType: domain.SourceHTTP}, []domain.Rule{
		{ID: "empty", Name: "empty", Enabled: true, DestType: domain.DestLocal},
	})
	if res.Matched {
		t.Fatalf("rule without criteria must not match")
	}

	// Disabled rules are ignored.
	res = domain.EvaluateRules(domain.RuleMatchInput{Name: "movie.mkv", Category: "filme"}, rules)
	if res.Matched {
		t.Fatalf("disabled rule must not match, got %+v", res)
	}
}

func TestScheduleBandwidthAndSeedHelpers(t *testing.T) {
	for _, tc := range []struct {
		name string
		when time.Time
		ok   bool
	}{
		{"inside-day", time.Date(2026, 1, 2, 12, 0, 0, 0, time.UTC), true},
		{"before-day", time.Date(2026, 1, 2, 7, 59, 0, 0, time.UTC), false},
		{"at-day-end", time.Date(2026, 1, 2, 22, 0, 0, 0, time.UTC), false},
		{"inside-overnight", time.Date(2026, 1, 2, 2, 0, 0, 0, time.UTC), true},
		{"outside-overnight", time.Date(2026, 1, 2, 12, 0, 0, 0, time.UTC), false},
	} {
		var ok bool
		if tc.name == "inside-overnight" || tc.name == "outside-overnight" {
			ok = domain.IsInScheduleWindow(tc.when, "22:00", "06:00")
		} else {
			ok = domain.IsInScheduleWindow(tc.when, "08:00", "22:00")
		}
		if ok != tc.ok {
			t.Fatalf("%s: expected %v got %v", tc.name, tc.ok, ok)
		}
	}
	// start == end means "always inside".
	if !domain.IsInScheduleWindow(time.Now(), "05:00", "05:00") {
		t.Fatal("expected start==end window to be always active")
	}
	// Invalid inputs never panic and report false.
	if domain.IsInScheduleWindow(time.Now(), "25:00", "06:00") {
		t.Fatal("invalid start must not match")
	}
	if _, err := domain.ParseClockMinutes("8:0:0"); err == nil {
		t.Fatal("expected parse error for HH:MM:SS")
	}
	if _, err := domain.ParseClockMinutes("ab:cd"); err == nil {
		t.Fatal("expected parse error for non-numeric clock")
	}
	if _, err := domain.ParseClockMinutes("07:99"); err == nil {
		t.Fatal("expected parse error for out-of-range minutes")
	}

	settings := domain.BandwidthSettings{
		GlobalMaxDownBps: 8 << 20, GlobalMaxUpBps: 2 << 20,
		ScheduleEnabled: true, ScheduleStart: "00:00", ScheduleEnd: "23:59",
		ScheduleDownBps: 1 << 20, ScheduleUpBps: 256 << 10,
	}
	down, up := domain.EffectiveBandwidthLimits(settings, 0, 0, time.Date(2026, 1, 2, 12, 0, 0, 0, time.UTC))
	if down != 1<<20 || up != 256<<10 {
		t.Fatalf("expected schedule caps to win, got down=%d up=%d", down, up)
	}
	// Strictest non-zero cap wins; zero means unlimited.
	down, up = domain.EffectiveBandwidthLimits(domain.BandwidthSettings{}, 512<<10, 0, time.Now())
	if down != 512<<10 || up != 0 {
		t.Fatalf("expected per-job cap + unlimited upload, got down=%d up=%d", down, up)
	}
	down, _ = domain.EffectiveBandwidthLimits(domain.BandwidthSettings{GlobalMaxDownBps: 2 << 20}, 1<<20, 0, time.Now())
	if down != 1<<20 {
		t.Fatalf("expected stricter per-job cap, got %d", down)
	}
	down, _ = domain.EffectiveBandwidthLimits(domain.BandwidthSettings{GlobalMaxDownBps: 1 << 20}, 2<<20, 0, time.Now())
	if down != 1<<20 {
		t.Fatalf("expected global cap to win, got %d", down)
	}

	if got := domain.ComputeSeedRatio(0, 10); got != 0 {
		t.Fatalf("expected zero ratio without download, got %v", got)
	}
	if got := domain.ComputeSeedRatio(100, 0); got != 0 {
		t.Fatalf("expected zero ratio without upload, got %v", got)
	}
	if got := domain.ComputeSeedRatio(100, 50); got != 0.5 {
		t.Fatalf("expected 0.5 ratio, got %v", got)
	}
	if !domain.ShouldStopSeeding(100, 0, 0) {
		t.Fatal("ratio<=0 must stop seeding immediately")
	}
	if domain.ShouldStopSeeding(100, 10, 2) {
		t.Fatal("must keep seeding below max ratio")
	}

	for _, state := range []domain.JobState{domain.JobCompleted, domain.JobFailed, domain.JobCancelled} {
		if !state.IsTerminal() {
			t.Fatalf("%s must be terminal", state)
		}
	}
	for _, state := range []domain.JobState{domain.JobQueued, domain.JobDownloading, domain.JobPaused, domain.JobSeeding} {
		if state.IsTerminal() {
			t.Fatalf("%s must not be terminal", state)
		}
	}

	def := domain.DefaultSettings()
	if def.DefaultDestType != string(domain.DestLocal) || def.TempCleanupHours <= 0 || def.DiskSafetyMarginB == 0 {
		t.Fatalf("unexpected default settings: %+v", def)
	}
}

func TestSuiteInboxResolutionErrors(t *testing.T) {
	if _, err := domain.ResolveSuiteInboxPath("", "matine", ""); err == nil {
		t.Fatal("expected error without SUITE_DATA_ROOT")
	}
	if _, err := domain.ResolveSuiteInboxPath("/srv/suite", "unknown-app", ""); err == nil {
		t.Fatal("expected error for unknown suite app")
	}
	if _, ok := domain.SuiteInboxFolder("Vitrola"); !ok {
		t.Fatal("expected case-insensitive suite app lookup")
	}
	if folder, ok := domain.SuiteInboxFolder("vitrola"); !ok || folder != "discoteca" {
		t.Fatalf("expected legacy folder mapping, got %q ok=%v", folder, ok)
	}
	if _, err := domain.ResolveSuiteInboxPath("/srv/suite", "matine", "../../etc/passwd"); !errors.Is(err, domain.ErrPathTraversal) {
		t.Fatalf("expected traversal rejection, got %v", err)
	}
	got, err := domain.ResolveSuiteInboxPath("/srv/suite", "matine", "2026/filmes")
	if err != nil || got != "/srv/suite/cinemateca/inbox/2026/filmes" {
		t.Fatalf("unexpected inbox path %q err=%v", got, err)
	}

	if _, err := domain.SafeJoin("", "x"); err == nil {
		t.Fatal("expected error for empty base")
	}
	if _, err := domain.SafeJoin("/srv", "/abs"); !errors.Is(err, domain.ErrPathTraversal) {
		t.Fatalf("expected absolute path rejection, got %v", err)
	}
	if _, err := domain.SafeJoin("/srv", "a\x00b"); !errors.Is(err, domain.ErrPathTraversal) {
		t.Fatalf("expected NUL rejection, got %v", err)
	}
	if got, err := domain.SafeJoin("/srv", "  "); err != nil || got != "/srv" {
		t.Fatalf("expected blank subpath to resolve to base, got %q err=%v", got, err)
	}
}
