package controller_test

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/selfstream-hub/enxame/internal/controller"
	"github.com/selfstream-hub/enxame/internal/domain"
)

// demoAgentTokens maps the seeded demo nodes to the agent tokens accepted by HandleAgentProgress.
var demoAgentTokens = map[string]string{
	"demo-homelab": "demo-homelab-agent",
	"demo-rpi":     "demo-rpi-agent",
}

func setMaxActive(t *testing.T, hv *harness, n int) {
	t.Helper()
	cfg, err := hv.st.GetSettings()
	if err != nil {
		t.Fatalf("GetSettings: %v", err)
	}
	cfg.MaxActiveJobs = n
	if _, err := hv.ctrl.UpdateSettings(context.Background(), cfg); err != nil {
		t.Fatalf("UpdateSettings(maxActiveJobs=%d): %v", n, err)
	}
}

func createDemoJob(t *testing.T, hv *harness, name string, priority int) domain.Job {
	t.Helper()
	job, _, err := hv.ctrl.CreateJob(context.Background(), controller.CreateJobRequest{
		SourceType: domain.SourceHTTP,
		SourceURI:  "http://127.0.0.1:1/" + name,
		Name:       name,
		Category:   "iso",
		DestType:   domain.DestLocal,
		Priority:   priority,
	})
	if err != nil {
		t.Fatalf("CreateJob %s: %v", name, err)
	}
	return job
}

func completeDemoJob(t *testing.T, hv *harness, job domain.Job) {
	t.Helper()
	fresh, err := hv.st.GetJob(job.ID)
	if err != nil {
		t.Fatalf("GetJob %s: %v", job.ID, err)
	}
	if _, err := hv.ctrl.HandleAgentProgress(fresh.ID, demoAgentTokens[fresh.AssignedNodeID], domain.AgentTaskProgress{
		JobID: fresh.ID, State: domain.JobCompleted, Progress: 1, FinalPath: "/tmp/" + fresh.Name,
	}); err != nil {
		t.Fatalf("complete %s: %v", job.ID, err)
	}
}

func mustState(t *testing.T, hv *harness, jobID string, want domain.JobState) domain.Job {
	t.Helper()
	j, err := hv.st.GetJob(jobID)
	if err != nil {
		t.Fatalf("GetJob %s: %v", jobID, err)
	}
	if j.State != want {
		t.Fatalf("job %s: expected state %s, got %s (err=%q)", jobID, want, j.State, j.ErrorMsg)
	}
	return j
}

func hasEvent(t *testing.T, hv *harness, jobID, substr string) bool {
	t.Helper()
	events, err := hv.st.ListJobEvents(jobID, 50)
	if err != nil {
		t.Fatalf("ListJobEvents: %v", err)
	}
	for _, ev := range events {
		if strings.Contains(ev.Message, substr) {
			return true
		}
	}
	return false
}

func TestJobPriorityPersistedAndClamped(t *testing.T) {
	hv := newHarness(t, controller.Config{DemoMode: true})

	for _, tc := range []struct {
		name string
		in   int
		want int
	}{
		{"alta.iso", 7, domain.PriorityHigh},
		{"baixa.iso", -3, domain.PriorityLow},
		{"normal.iso", 0, domain.PriorityNormal},
	} {
		resp, raw := apiDo(t, http.MethodPost, hv.srv.URL+"/v1/jobs", map[string]any{
			"sourceUri": "http://127.0.0.1:1/" + tc.name, "name": tc.name, "category": "iso", "priority": tc.in,
		}, "")
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("create %s: HTTP %d %s", tc.name, resp.StatusCode, raw)
		}
		var out struct {
			Job map[string]any `json:"job"`
		}
		if err := json.Unmarshal(raw, &out); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if got, ok := out.Job["priority"].(float64); !ok || int(got) != tc.want {
			t.Fatalf("%s: expected JSON priority %d, got %v", tc.name, tc.want, out.Job["priority"])
		}
		stored, err := hv.st.GetJob(out.Job["id"].(string))
		if err != nil || stored.Priority != tc.want {
			t.Fatalf("%s: expected stored priority %d, got %d err=%v", tc.name, tc.want, stored.Priority, err)
		}
	}
}

func TestMaxActiveJobsQueuesAndPumpsOnCompletionAndCancel(t *testing.T) {
	hv := newHarness(t, controller.Config{DemoMode: true})
	setMaxActive(t, hv, 1)

	first := createDemoJob(t, hv, "first.iso", 0)
	mustState(t, hv, first.ID, domain.JobDownloading)

	second := createDemoJob(t, hv, "second.iso", 0)
	if second.State != domain.JobQueued {
		t.Fatalf("expected second job queued, got %s", second.State)
	}
	if !hasEvent(t, hv, second.ID, "Na fila: limite de 1 download simultâneo") {
		t.Fatalf("expected pt-BR queue event on second job")
	}

	// Completing the first job frees the slot; the pump is async after agent callbacks.
	completeDemoJob(t, hv, first)
	waitForJobState(t, hv.st, second.ID, domain.JobDownloading, 2*time.Second)

	third := createDemoJob(t, hv, "third.iso", 0)
	mustState(t, hv, third.ID, domain.JobQueued)

	// Cancelling the running job dispatches the next one synchronously.
	if _, err := hv.ctrl.CancelJob(context.Background(), second.ID); err != nil {
		t.Fatalf("CancelJob: %v", err)
	}
	mustState(t, hv, third.ID, domain.JobDownloading)

	// Seeding does not occupy a slot.
	fourth := createDemoJob(t, hv, "fourth.iso", 0)
	mustState(t, hv, fourth.ID, domain.JobQueued)
	thirdJob, _ := hv.st.GetJob(third.ID)
	if _, err := hv.ctrl.HandleAgentProgress(third.ID, demoAgentTokens[thirdJob.AssignedNodeID], domain.AgentTaskProgress{
		JobID: third.ID, State: domain.JobSeeding, Progress: 1,
	}); err != nil {
		t.Fatalf("seeding progress: %v", err)
	}
	waitForJobState(t, hv.st, fourth.ID, domain.JobDownloading, 2*time.Second)

	// Raising the limit to unlimited drains the queue.
	fifth := createDemoJob(t, hv, "fifth.iso", 0)
	mustState(t, hv, fifth.ID, domain.JobQueued)
	setMaxActive(t, hv, 0)
	mustState(t, hv, fifth.ID, domain.JobDownloading)
}

func TestQueueDispatchesHigherPriorityFirst(t *testing.T) {
	hv := newHarness(t, controller.Config{DemoMode: true})
	setMaxActive(t, hv, 1)

	running := createDemoJob(t, hv, "running.iso", 0)
	olderNormal := createDemoJob(t, hv, "older-normal.iso", 0)
	low := createDemoJob(t, hv, "low.iso", domain.PriorityLow)
	high := createDemoJob(t, hv, "newer-high.iso", domain.PriorityHigh)
	for _, j := range []domain.Job{olderNormal, low, high} {
		mustState(t, hv, j.ID, domain.JobQueued)
	}

	if _, err := hv.ctrl.CancelJob(context.Background(), running.ID); err != nil {
		t.Fatalf("CancelJob: %v", err)
	}
	mustState(t, hv, high.ID, domain.JobDownloading)
	mustState(t, hv, olderNormal.ID, domain.JobQueued)

	// PATCH raises the low job above the older normal one.
	resp, raw := apiDo(t, http.MethodPatch, hv.srv.URL+"/v1/jobs/"+low.ID, map[string]any{"priority": 1}, "")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH priority: HTTP %d %s", resp.StatusCode, raw)
	}
	if _, err := hv.ctrl.PauseJob(context.Background(), high.ID); err != nil {
		t.Fatalf("PauseJob: %v", err)
	}
	mustState(t, hv, low.ID, domain.JobDownloading)
	mustState(t, hv, olderNormal.ID, domain.JobQueued)

	// Resuming while the slot is taken puts the job back in the queue.
	resumed, err := hv.ctrl.ResumeJob(context.Background(), high.ID)
	if err != nil {
		t.Fatalf("ResumeJob: %v", err)
	}
	if resumed.State != domain.JobQueued {
		t.Fatalf("expected resumed job queued while full, got %s", resumed.State)
	}
	// Deleting the running job frees the slot for the (high) resumed job.
	resp, raw = apiDo(t, http.MethodDelete, hv.srv.URL+"/v1/jobs/"+low.ID, nil, "")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("DELETE: HTTP %d %s", resp.StatusCode, raw)
	}
	mustState(t, hv, high.ID, domain.JobDownloading)
	mustState(t, hv, olderNormal.ID, domain.JobQueued)
}

func TestFanoutCountsOnlyLeafJobs(t *testing.T) {
	hv := newHarness(t, controller.Config{DemoMode: true})
	setMaxActive(t, hv, 1)

	parent, children, err := hv.ctrl.CreateJob(context.Background(), controller.CreateJobRequest{
		SourceType:    domain.SourceHTTP,
		SourceURI:     "http://127.0.0.1:1/fanout.iso",
		Name:          "fanout.iso",
		Category:      "iso",
		PlacementMode: domain.PlacementFanout,
		DestType:      domain.DestLocal,
	})
	if err != nil {
		t.Fatalf("fanout CreateJob: %v", err)
	}
	if len(children) != 2 {
		t.Fatalf("expected 2 fan-out children, got %d", len(children))
	}
	if children[0].State != domain.JobDownloading || children[1].State != domain.JobQueued {
		t.Fatalf("expected [downloading, queued] children, got [%s, %s]", children[0].State, children[1].State)
	}
	// The parent only aggregates; it must not consume the slot of its second child.
	completeDemoJob(t, hv, children[0])
	waitForJobState(t, hv.st, children[1].ID, domain.JobDownloading, 2*time.Second)
	if p := mustState(t, hv, parent.ID, domain.JobDownloading); p.ParentJobID != "" {
		t.Fatalf("unexpected parent of parent: %+v", p)
	}
	completeDemoJob(t, hv, children[1])
	waitForJobState(t, hv.st, parent.ID, domain.JobCompleted, 2*time.Second)
}

func TestPatchJobValidationAndEvents(t *testing.T) {
	hv := newHarness(t, controller.Config{DemoMode: true})
	job := createDemoJob(t, hv, "patch-me.iso", 0)
	url := hv.srv.URL + "/v1/jobs/" + job.ID

	ch, unsub := hv.ctrl.SubscribeSSE()
	defer unsub()

	resp, raw := apiDo(t, http.MethodPatch, url, map[string]any{
		"priority": 9, "name": "  Novo nome.iso  ", "category": "filme",
		"maxDownBps": 1024, "maxUpBps": 0, "maxSeedRatio": 1.5,
	}, "")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PATCH: HTTP %d %s", resp.StatusCode, raw)
	}
	var out struct {
		Job domain.Job `json:"job"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if out.Job.ID != job.ID || out.Job.Priority != 1 || out.Job.Name != "Novo nome.iso" || out.Job.Category != "filme" ||
		out.Job.MaxDownBps != 1024 || out.Job.MaxSeedRatio != 1.5 {
		t.Fatalf("unexpected patched job: %+v", out.Job)
	}
	stored, _ := hv.st.GetJob(job.ID)
	if stored.Priority != 1 || stored.Name != "Novo nome.iso" || stored.MaxDownBps != 1024 {
		t.Fatalf("patch not persisted: %+v", stored)
	}
	for _, msg := range []string{"Prioridade alterada para alta", `Nome alterado para "Novo nome.iso"`, "Categoria alterada", "Limites de banda"} {
		if !hasEvent(t, hv, job.ID, msg) {
			t.Fatalf("missing job event %q", msg)
		}
	}
	gotSSE := false
	deadline := time.After(2 * time.Second)
	for !gotSSE {
		select {
		case ev := <-ch:
			if j, ok := ev.Payload.(domain.Job); ok && ev.Type == "job.updated" && j.ID == job.ID && j.Priority == 1 {
				gotSSE = true
			}
		case <-deadline:
			t.Fatalf("expected job.updated SSE broadcast")
		}
	}

	// Empty patch is a no-op that still returns the job.
	if resp, raw := apiDo(t, http.MethodPatch, url, map[string]any{}, ""); resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), job.ID) {
		t.Fatalf("empty PATCH: HTTP %d %s", resp.StatusCode, raw)
	}

	for _, tc := range []struct {
		name string
		body any
	}{
		{"empty name", map[string]any{"name": "   "}},
		{"negative down", map[string]any{"maxDownBps": -1}},
		{"negative up", map[string]any{"maxUpBps": -5}},
		{"negative seed ratio", map[string]any{"maxSeedRatio": -0.5}},
		{"invalid json", "{not json"},
	} {
		resp, raw := apiDo(t, http.MethodPatch, url, tc.body, "")
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("%s: expected 400, got %d %s", tc.name, resp.StatusCode, raw)
		}
		var e map[string]string
		_ = json.Unmarshal(raw, &e)
		if e["message"] == "" {
			t.Fatalf("%s: expected pt-BR message, got %s", tc.name, raw)
		}
	}
	if resp, raw := apiDo(t, http.MethodPatch, hv.srv.URL+"/v1/jobs/job-inexistente", map[string]any{"priority": 1}, ""); resp.StatusCode != http.StatusNotFound {
		t.Fatalf("unknown job: expected 404, got %d %s", resp.StatusCode, raw)
	}
	// Validation must not have touched the stored job.
	if after, _ := hv.st.GetJob(job.ID); after.Name != "Novo nome.iso" || after.MaxDownBps != 1024 {
		t.Fatalf("invalid PATCH mutated job: %+v", after)
	}
}

func TestSettingsMaxActiveJobsDefaultAndValidation(t *testing.T) {
	hv := newHarness(t, controller.Config{})

	resp, raw := apiDo(t, http.MethodGet, hv.srv.URL+"/v1/settings", nil, "")
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"maxActiveJobs":0`) {
		t.Fatalf("expected default maxActiveJobs 0, got %d %s", resp.StatusCode, raw)
	}
	for _, bad := range []int{-1, domain.MaxActiveJobsLimit + 1} {
		cfg := domain.DefaultSettings()
		cfg.MaxActiveJobs = bad
		resp, raw := apiDo(t, http.MethodPut, hv.srv.URL+"/v1/settings", cfg, "")
		if resp.StatusCode != http.StatusBadRequest || !strings.Contains(string(raw), "downloads simultâneos") {
			t.Fatalf("maxActiveJobs=%d: expected 400 pt-BR, got %d %s", bad, resp.StatusCode, raw)
		}
	}
	cfg := domain.DefaultSettings()
	cfg.MaxActiveJobs = 3
	if resp, raw := apiDo(t, http.MethodPut, hv.srv.URL+"/v1/settings", cfg, ""); resp.StatusCode != http.StatusOK {
		t.Fatalf("valid settings: HTTP %d %s", resp.StatusCode, raw)
	}
	if saved, _ := hv.st.GetSettings(); saved.MaxActiveJobs != 3 {
		t.Fatalf("expected saved maxActiveJobs 3, got %d", saved.MaxActiveJobs)
	}
}

// scriptedAgent is a fake enxame-node whose task endpoints follow test-controlled status codes.
type scriptedAgent struct {
	srv        *httptest.Server
	postStatus atomic.Int32 // status for POST /agent/v1/tasks (0 = 202)
	getStatus  atomic.Int32 // status for GET /agent/v1/tasks/{id} (0 = 404)
	activeJobs atomic.Int32 // reported by /agent/v1/status
	posts      atomic.Int32
}

func newScriptedAgent(t *testing.T, maxConcurrent int) *scriptedAgent {
	t.Helper()
	a := &scriptedAgent{}
	a.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/agent/v1/status":
			_ = json.NewEncoder(w).Encode(domain.NodeCapacity{
				Name: "scripted", Engine: "aria2", FreeBytes: 100 << 30, TotalBytes: 200 << 30,
				ActiveJobs: int(a.activeJobs.Load()), MaxConcurrent: maxConcurrent,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/agent/v1/tasks":
			a.posts.Add(1)
			if st := int(a.postStatus.Load()); st != 0 {
				w.WriteHeader(st)
				_, _ = w.Write([]byte(`{"error":"node_at_capacity","message":"Node reached maxConcurrent active jobs."}`))
				return
			}
			w.WriteHeader(http.StatusAccepted)
			_, _ = w.Write([]byte(`{}`))
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/agent/v1/tasks/"):
			st := int(a.getStatus.Load())
			if st == 0 || st == http.StatusNotFound {
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte(`{"error":"not_found"}`))
				return
			}
			id := strings.TrimPrefix(r.URL.Path, "/agent/v1/tasks/")
			_ = json.NewEncoder(w).Encode(domain.AgentTaskProgress{JobID: id, State: domain.JobDownloading, Progress: 0.5, Peers: 3})
		default:
			_, _ = w.Write([]byte(`{"ok":true}`))
		}
	}))
	t.Cleanup(a.srv.Close)
	return a
}

func registerScripted(t *testing.T, hv *harness, a *scriptedAgent) controller.RegisterNodeResponse {
	t.Helper()
	res, err := hv.ctrl.RegisterNode(context.Background(), controller.RegisterNodeRequest{
		ID: "n-scripted", Name: "homelab", BaseURL: a.srv.URL,
		AgentToken: "6666666666666666666666666666666666666666666666666666666666666666",
	})
	if err != nil || res.Node.Status != domain.NodeOnline {
		t.Fatalf("register scripted agent: %+v err=%v", res, err)
	}
	return res
}

func createOnScripted(t *testing.T, hv *harness, name string) domain.Job {
	t.Helper()
	job, _, err := hv.ctrl.CreateJob(context.Background(), controller.CreateJobRequest{
		SourceType: domain.SourceHTTP, SourceURI: "http://127.0.0.1:1/" + name, Name: name,
		PlacementMode: domain.PlacementManual, TargetNodeID: "n-scripted", DestType: domain.DestLocal,
	})
	if err != nil {
		t.Fatalf("CreateJob %s: %v", name, err)
	}
	return job
}

func TestNodeAtCapacityRequeuesInsteadOfFailing(t *testing.T) {
	hv := newHarness(t, controller.Config{})
	agent := newScriptedAgent(t, 2)
	registerScripted(t, hv, agent)

	agent.postStatus.Store(http.StatusTooManyRequests)
	job := createOnScripted(t, hv, "busy.bin")
	mustState(t, hv, job.ID, domain.JobQueued)
	if !hasEvent(t, hv, job.ID, "ocupado; aguardando vaga") {
		t.Fatalf("expected pt-BR backpressure event")
	}
	node, _ := hv.st.GetNode("n-scripted")
	if node.ActiveJobs < node.MaxConcurrent {
		t.Fatalf("expected node marked full after 429, got %d/%d", node.ActiveJobs, node.MaxConcurrent)
	}

	// While the node is marked full the pump must not hammer it.
	postsBefore := agent.posts.Load()
	hv.ctrl.PumpQueue()
	if agent.posts.Load() != postsBefore {
		t.Fatalf("pump retried a node marked full")
	}
	mustState(t, hv, job.ID, domain.JobQueued)

	// Fresh capacity (status refresh/heartbeat) lets the pump dispatch it.
	agent.postStatus.Store(0)
	if _, err := hv.ctrl.RefreshNode(context.Background(), "n-scripted"); err != nil {
		t.Fatalf("RefreshNode: %v", err)
	}
	hv.ctrl.PumpQueue()
	mustState(t, hv, job.ID, domain.JobDownloading)
}

func TestReconcileRequeuesOrphanedJobsAndCapsRetries(t *testing.T) {
	hv := newHarness(t, controller.Config{StaleJobAfter: time.Millisecond, MaxAutoRequeues: 2})
	agent := newScriptedAgent(t, 4)
	registerScripted(t, hv, agent)

	job := createOnScripted(t, hv, "orphan.bin")
	mustState(t, hv, job.ID, domain.JobDownloading)

	// Agent still knows the task: reconciliation refreshes progress, no requeue.
	agent.getStatus.Store(http.StatusOK)
	time.Sleep(5 * time.Millisecond)
	hv.ctrl.ReconcileStaleJobs(context.Background())
	if j := mustState(t, hv, job.ID, domain.JobDownloading); j.Progress != 0.5 || j.Peers != 3 || j.RequeueCount != 0 {
		t.Fatalf("expected refreshed progress without requeue, got %+v", j)
	}

	// Agent restarted (404): requeued and re-dispatched by the pump, twice.
	agent.getStatus.Store(http.StatusNotFound)
	for want := 1; want <= 2; want++ {
		time.Sleep(5 * time.Millisecond)
		hv.ctrl.ReconcileStaleJobs(context.Background())
		j := mustState(t, hv, job.ID, domain.JobDownloading)
		if j.RequeueCount != want {
			t.Fatalf("expected requeueCount %d, got %d", want, j.RequeueCount)
		}
	}
	if !hasEvent(t, hv, job.ID, "Nó reiniciou; download recolocado na fila") {
		t.Fatalf("expected pt-BR requeue event")
	}
	if got := agent.posts.Load(); got != 3 {
		t.Fatalf("expected 3 task dispatches (initial + 2 requeues), got %d", got)
	}

	// Budget spent: the next orphan detection fails the job with a readable message.
	time.Sleep(5 * time.Millisecond)
	hv.ctrl.ReconcileStaleJobs(context.Background())
	failed := mustState(t, hv, job.ID, domain.JobFailed)
	if !strings.Contains(failed.ErrorMsg, "perdeu este download") {
		t.Fatalf("expected readable failure, got %q", failed.ErrorMsg)
	}

	// Manual resume restores the budget.
	resumed, err := hv.ctrl.ResumeJob(context.Background(), job.ID)
	if err != nil || resumed.State != domain.JobDownloading {
		t.Fatalf("ResumeJob: %+v err=%v", resumed, err)
	}
	if j, _ := hv.st.GetJob(job.ID); j.RequeueCount != 0 {
		t.Fatalf("expected requeueCount reset on manual resume, got %d", j.RequeueCount)
	}
}

func TestReconcileOfflineNodeAndHeartbeatTrigger(t *testing.T) {
	hv := newHarness(t, controller.Config{StaleJobAfter: time.Millisecond})
	agent := newScriptedAgent(t, 4)
	reg := registerScripted(t, hv, agent)

	// Heartbeat reporting zero tasks while the controller expects one -> immediate reconciliation.
	job := createOnScripted(t, hv, "restart.bin")
	mustState(t, hv, job.ID, domain.JobDownloading)
	time.Sleep(5 * time.Millisecond)
	if _, err := hv.ctrl.HandleNodeHeartbeat("n-scripted", reg.HeartbeatToken, domain.NodeCapacity{
		Name: "homelab", Engine: "aria2", ActiveJobs: 0, MaxConcurrent: 4,
	}); err != nil {
		t.Fatalf("heartbeat: %v", err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for !hasEvent(t, hv, job.ID, "Nó reiniciou") {
		if time.Now().After(deadline) {
			t.Fatalf("heartbeat did not trigger reconciliation")
		}
		time.Sleep(20 * time.Millisecond)
	}
	waitForJobState(t, hv.st, job.ID, domain.JobDownloading, 2*time.Second)

	// Node gone offline past the threshold: requeued, waits for its node (manual placement).
	agent.srv.Close()
	node, _ := hv.st.GetNode("n-scripted")
	node.Status = domain.NodeOffline
	node.LastSeenAt = time.Now().Add(-time.Hour)
	if err := hv.st.UpsertNode(node); err != nil {
		t.Fatalf("UpsertNode: %v", err)
	}
	// Retry briefly: the heartbeat-triggered reconciliation goroutine may still be finishing.
	deadline = time.Now().Add(2 * time.Second)
	for {
		time.Sleep(5 * time.Millisecond)
		hv.ctrl.ReconcileStaleJobs(context.Background())
		if j, _ := hv.st.GetJob(job.ID); j.State == domain.JobQueued || time.Now().After(deadline) {
			break
		}
	}
	mustState(t, hv, job.ID, domain.JobQueued)
	if !hasEvent(t, hv, job.ID, "offline; download recolocado na fila") {
		t.Fatalf("expected offline requeue event")
	}
}

func TestFanoutParentDoesNotConsumeSlot(t *testing.T) {
	hv := newHarness(t, controller.Config{DemoMode: true})
	setMaxActive(t, hv, 2)

	parent, children, err := hv.ctrl.CreateJob(context.Background(), controller.CreateJobRequest{
		SourceType: domain.SourceHTTP, SourceURI: "http://127.0.0.1:1/both.iso", Name: "both.iso",
		Category: "iso", PlacementMode: domain.PlacementFanout, DestType: domain.DestLocal,
	})
	if err != nil || len(children) != 2 {
		t.Fatalf("fanout CreateJob: children=%d err=%v", len(children), err)
	}
	for _, ch := range children {
		mustState(t, hv, ch.ID, domain.JobDownloading)
	}
	standalone := createDemoJob(t, hv, "standalone.iso", 0)
	mustState(t, hv, standalone.ID, domain.JobQueued)

	// One child done: 1 leaf active (the parent still reads "downloading" but must not count).
	completeDemoJob(t, hv, children[0])
	waitForJobState(t, hv.st, standalone.ID, domain.JobDownloading, 2*time.Second)
	p := mustState(t, hv, parent.ID, domain.JobDownloading)
	if p.AssignedNodeID != "" {
		t.Fatalf("fan-out parent must never be dispatched itself, got node %q", p.AssignedNodeID)
	}
}
