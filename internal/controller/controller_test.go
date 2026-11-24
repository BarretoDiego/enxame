package controller_test

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/selfstream-hub/enxame/internal/controller"
	"github.com/selfstream-hub/enxame/internal/domain"
	"github.com/selfstream-hub/enxame/internal/store"
	"github.com/selfstream-hub/kit-go/pairing"
)

// harness bundles a controller with its store, pairing server and HTTP test server.
type harness struct {
	ctrl *controller.Controller
	st   *store.Store
	srv  *httptest.Server
	h    http.Handler
	dir  string
}

func newHarness(t *testing.T, cfg controller.Config) *harness {
	t.Helper()
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "enxame.sqlite"))
	if err != nil {
		t.Fatalf("store.Open: %v", err)
	}
	pairSrv, err := pairing.NewServer(pairing.ServerOptions{DevicesFile: filepath.Join(dir, "devices.json")})
	if err != nil {
		t.Fatalf("pairing.NewServer: %v", err)
	}
	if cfg.ServerName == "" {
		cfg.ServerName = "Test-Rig"
	}
	if cfg.DataDir == "" {
		cfg.DataDir = dir
	}
	ctrl, err := controller.New(cfg, st, pairSrv)
	if err != nil {
		t.Fatalf("controller.New: %v", err)
	}
	h, err := ctrl.Handler()
	if err != nil {
		t.Fatalf("ctrl.Handler: %v", err)
	}
	srv := httptest.NewServer(h)
	t.Cleanup(func() {
		srv.Close()
		ctrl.Close()
		_ = st.Close()
	})
	return &harness{ctrl: ctrl, st: st, srv: srv, h: h, dir: dir}
}

// fakeAgent implements the minimal enxame-node agent surface used by the controller.
func fakeAgent(t *testing.T, name string, freeBytes, totalBytes uint64, taskStatus int) *httptest.Server {
	t.Helper()
	var taskCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/agent/v1/status":
			_ = json.NewEncoder(w).Encode(domain.NodeCapacity{
				NodeID:        name,
				Name:          name,
				Engine:        "native",
				FreeBytes:     freeBytes,
				TotalBytes:    totalBytes,
				MaxConcurrent: 4,
				Capabilities:  []string{"http", "torrent"},
			})
		case r.URL.Path == "/agent/v1/tasks":
			taskCalls.Add(1)
			if taskStatus >= 300 {
				w.WriteHeader(taskStatus)
				_, _ = w.Write([]byte(`{"error":"boom"}`))
				return
			}
			w.WriteHeader(http.StatusAccepted)
			_, _ = w.Write([]byte(`{"jobId":"task"}`))
		default:
			_, _ = w.Write([]byte(`{"ok":true}`))
		}
	}))
	t.Cleanup(srv.Close)
	t.Cleanup(func() {
		if taskCalls.Load() == 0 {
			t.Logf("fake agent %s never received a task (check dispatch paths)", name)
		}
	})
	return srv
}

func apiDo(t *testing.T, method, url string, body any, token string) (*http.Response, []byte) {
	t.Helper()
	var rdr io.Reader
	if body != nil {
		switch b := body.(type) {
		case string:
			rdr = strings.NewReader(b)
		default:
			raw, err := json.Marshal(b)
			if err != nil {
				t.Fatalf("marshal body: %v", err)
			}
			rdr = strings.NewReader(string(raw))
		}
	}
	req, err := http.NewRequest(method, url, rdr)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, url, err)
	}
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	_ = resp.Body.Close()
	return resp, raw
}

func TestJobFailureResumeProgressAndFanoutRollup(t *testing.T) {
	hv := newHarness(t, controller.Config{CallbackBaseURL: ""})

	// Node that always rejects tasks -> exercises failJob + postAgentCommand error paths.
	broken := fakeAgent(t, "broken", 10<<30, 20<<30, http.StatusInternalServerError)
	// Node that fails status probes (covers RefreshNode non-200 and decode-error branches).
	badStatus := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/agent/v1/status" {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer badStatus.Close()
	// Node that returns malformed status JSON.
	badJSON := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/agent/v1/status" {
			_, _ = w.Write([]byte("not-json"))
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer badJSON.Close()

	good1 := fakeAgent(t, "good1", 300<<30, 500<<30, 0)
	good2 := fakeAgent(t, "good2", 200<<30, 500<<30, 0)

	const tokBroken = "1111111111111111111111111111111111111111111111111111111111111111"
	const tokBad = "2222222222222222222222222222222222222222222222222222222222222222"
	const tokBadJSON = "3333333333333333333333333333333333333333333333333333333333333333"
	const tokGood1 = "4444444444444444444444444444444444444444444444444444444444444444"
	const tokGood2 = "5555555555555555555555555555555555555555555555555555555555555555"

	regBroken, err := hv.ctrl.RegisterNode(context.Background(), controller.RegisterNodeRequest{
		ID: "n-broken", Name: "broken", BaseURL: broken.URL, AgentToken: tokBroken,
	})
	if err != nil {
		t.Fatalf("register broken: %v", err)
	}
	if regBroken.Node.Status != domain.NodeOnline {
		t.Fatalf("expected broken node online (status probe healthy), got %s", regBroken.Node.Status)
	}

	for _, tc := range []struct {
		id, name, url, token string
	}{
		{"n-bad", "bad", badStatus.URL, tokBad},
		{"n-badjson", "badjson", badJSON.URL, tokBadJSON},
	} {
		if _, err := hv.ctrl.RegisterNode(context.Background(), controller.RegisterNodeRequest{
			ID: tc.id, Name: tc.name, BaseURL: tc.url, AgentToken: tc.token,
		}); err != nil {
			t.Fatalf("register %s: %v", tc.name, err)
		}
		if _, err := hv.ctrl.RefreshNode(context.Background(), tc.id); err == nil {
			t.Fatalf("expected RefreshNode error for %s", tc.name)
		}
	}

	regGood1, err := hv.ctrl.RegisterNode(context.Background(), controller.RegisterNodeRequest{
		ID: "n-good1", Name: "good1", BaseURL: good1.URL, AgentToken: tokGood1,
		MaxConcurrent: 4, Tags: []string{"homelab", "storage"}, SuiteDataRoot: filepath.Join(hv.dir, "suite"),
	})
	if err != nil || regGood1.Node.Status != domain.NodeOnline {
		t.Fatalf("register good1: %+v err=%v", regGood1, err)
	}
	regGood2, err := hv.ctrl.RegisterNode(context.Background(), controller.RegisterNodeRequest{
		ID: "n-good2", Name: "good2", BaseURL: good2.URL, AgentToken: tokGood2, MaxConcurrent: 2,
	})
	if err != nil || regGood2.Node.Status != domain.NodeOnline {
		t.Fatalf("register good2: %+v err=%v", regGood2, err)
	}

	// 1. Job dispatched to a node that rejects /agent/v1/tasks must fail with a recorded error.
	failed, _, err := hv.ctrl.CreateJob(context.Background(), controller.CreateJobRequest{
		SourceType:    domain.SourceHTTP,
		SourceURI:     "http://127.0.0.1:1/never-fetched.bin",
		Name:          "never-fetched.bin",
		PlacementMode: domain.PlacementManual,
		TargetNodeID:  "n-broken",
		DestType:      domain.DestLocal,
	})
	if err != nil {
		t.Fatalf("create job on rejecting node: %v", err)
	}
	rejected, err := hv.st.GetJob(failed.ID)
	if err != nil {
		t.Fatalf("get rejected job: %v", err)
	}
	if rejected.State != domain.JobFailed || !strings.Contains(rejected.ErrorMsg, "rejected task") {
		t.Fatalf("expected dispatch rejection to fail the job, got %+v", rejected)
	}
	events, err := hv.st.ListJobEvents(failed.ID, 20)
	if err != nil || len(events) == 0 {
		t.Fatalf("expected failure event history, got %v err=%v", events, err)
	}

	// Remove the rejecting node so later placement decisions only see healthy nodes.
	if ok, err := hv.st.DeleteNode("n-broken"); err != nil || !ok {
		t.Fatalf("delete broken node: ok=%v err=%v", ok, err)
	}

	// 2. Resume a queued job whose assigned node is offline -> picks the freest online node.
	queued := domain.Job{
		ID:             "job-manual-resume",
		SourceType:     domain.SourceHTTP,
		SourceURI:      "http://127.0.0.1:1/resume-me.bin",
		Name:           "resume-me.bin",
		PlacementMode:  domain.PlacementManual,
		AssignedNodeID: "n-bad",
		DestType:       domain.DestLocal,
		State:          domain.JobPaused,
		CreatedAt:      time.Now().UTC(),
		UpdatedAt:      time.Now().UTC(),
	}
	if err := hv.st.CreateJob(queued); err != nil {
		t.Fatalf("seed job: %v", err)
	}
	resumed, err := hv.ctrl.ResumeJob(context.Background(), queued.ID)
	if err != nil {
		t.Fatalf("ResumeJob: %v", err)
	}
	if resumed.AssignedNodeID == "n-bad" || resumed.AssignedNodeID == "" || resumed.State != domain.JobDownloading {
		t.Fatalf("expected resume on a live node in downloading state, got %+v", resumed)
	}
	resumedNodeID := resumed.AssignedNodeID
	resumedToken := map[string]string{"n-good1": tokGood1, "n-good2": tokGood2}[resumedNodeID]
	if resumedToken == "" {
		t.Fatalf("unexpected resumed node %q", resumedNodeID)
	}

	// 3. Progress callbacks: invalid token, invalid heartbeat-token fallback, valid token, terminal.
	if _, err := hv.ctrl.HandleAgentProgress(queued.ID, "definitely-wrong", domain.AgentTaskProgress{}); err == nil {
		t.Fatalf("expected unauthorized progress callback error")
	}
	if _, err := hv.ctrl.HandleAgentProgress("missing-job", resumedToken, domain.AgentTaskProgress{}); err == nil {
		t.Fatalf("expected not-found error for unknown job")
	}
	prog := domain.AgentTaskProgress{
		JobID:           queued.ID,
		State:           domain.JobCompleted,
		Progress:        1,
		TotalBytes:      4096,
		DownloadedBytes: 4096,
		FinalPath:       "/tmp/resume-me.bin",
		SHA256:          "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
	}
	updated, err := hv.ctrl.HandleAgentProgress(queued.ID, resumedToken, prog)
	if err != nil {
		t.Fatalf("valid progress callback: %v", err)
	}
	if updated.State != domain.JobCompleted || updated.CompletedAt == nil {
		t.Fatalf("expected completed job with timestamp, got %+v", updated)
	}

	// Heartbeat-token fallback is also accepted for the assigned node.
	if resumedNodeID == "n-good1" {
		if _, err := hv.ctrl.HandleAgentProgress(queued.ID, regGood1.HeartbeatToken, prog); err != nil {
			t.Fatalf("heartbeat-token progress callback: %v", err)
		}
	}

	// 4. Fan-out across both healthy nodes and parent rollup.
	parent, children, err := hv.ctrl.CreateJob(context.Background(), controller.CreateJobRequest{
		SourceType:    domain.SourceHTTP,
		SourceURI:     "http://127.0.0.1:1/fanout.bin",
		Name:          "fanout.bin",
		PlacementMode: domain.PlacementFanout,
		DestType:      domain.DestLocal,
	})
	if err != nil {
		t.Fatalf("fanout CreateJob: %v", err)
	}
	if len(children) != 2 {
		t.Fatalf("expected 2 fan-out children, got %d", len(children))
	}
	if parent.State != domain.JobDispatching {
		t.Fatalf("expected dispatching parent, got %s", parent.State)
	}
	tokens := map[string]string{"n-good1": tokGood1, "n-good2": tokGood2}
	for _, ch := range children {
		tok, ok := tokens[ch.AssignedNodeID]
		if !ok {
			t.Fatalf("unexpected child node %q", ch.AssignedNodeID)
		}
		if _, err := hv.ctrl.HandleAgentProgress(ch.ID, tok, domain.AgentTaskProgress{
			JobID: ch.ID, State: domain.JobCompleted, Progress: 1, TotalBytes: 10, DownloadedBytes: 10,
		}); err != nil {
			t.Fatalf("child progress: %v", err)
		}
	}
	rolled, err := hv.st.GetJob(parent.ID)
	if err != nil {
		t.Fatalf("get parent: %v", err)
	}
	if rolled.State != domain.JobCompleted || rolled.Progress < 0.99 {
		t.Fatalf("expected rolled-up completed parent, got %+v", rolled)
	}

	// 5. Pause + cancel against a live node (postAgentCommand success path).
	paused, err := hv.ctrl.PauseJob(context.Background(), queued.ID)
	if err != nil || paused.State != domain.JobPaused {
		t.Fatalf("PauseJob: %+v err=%v", paused, err)
	}
	cancelled, err := hv.ctrl.CancelJob(context.Background(), queued.ID)
	if err != nil || cancelled.State != domain.JobCancelled {
		t.Fatalf("CancelJob: %+v err=%v", cancelled, err)
	}

	// 6. Settings propagation + cleanup against live nodes.
	settings := domain.DefaultSettings()
	settings.GlobalMaxDownBps = 1 << 20
	if _, err := hv.ctrl.UpdateSettings(context.Background(), settings); err != nil {
		t.Fatalf("UpdateSettings: %v", err)
	}
	if got := hv.ctrl.TriggerCleanup(context.Background()); got["nodesNotified"] != 2 {
		t.Fatalf("expected 2 nodes notified, got %+v", got)
	}

	// 7. Heartbeat with the issued one-time heartbeat token, then with a bad token.
	if _, err := hv.ctrl.HandleNodeHeartbeat("n-good1", "nope", domain.NodeCapacity{}); err == nil {
		t.Fatalf("expected heartbeat rejection for bad token")
	}
	node, err := hv.ctrl.HandleNodeHeartbeat("n-good1", regGood1.HeartbeatToken, domain.NodeCapacity{
		Engine: "aria2", FreeBytes: 42 << 30, TotalBytes: 64 << 30, MaxConcurrent: 3,
	})
	if err != nil || node.Engine != "aria2" || node.FreeBytes != 42<<30 {
		t.Fatalf("heartbeat capacity apply failed: %+v err=%v", node, err)
	}
}

func TestCreateJobInferenceAndPlacementErrors(t *testing.T) {
	hv := newHarness(t, controller.Config{})

	// No source at all -> validation error.
	if _, _, err := hv.ctrl.CreateJob(context.Background(), controller.CreateJobRequest{}); err == nil {
		t.Fatalf("expected error for empty create-job request")
	}

	// No online nodes -> ErrNoEligibleNode.
	if _, _, err := hv.ctrl.CreateJob(context.Background(), controller.CreateJobRequest{
		SourceURI: "http://127.0.0.1:1/movie.mkv",
	}); err == nil {
		t.Fatalf("expected no-eligible-node error without online nodes")
	}

	agent := fakeAgent(t, "solo", 128<<30, 256<<30, 0)
	const tok = "6666666666666666666666666666666666666666666666666666666666666666"
	if _, err := hv.ctrl.RegisterNode(context.Background(), controller.RegisterNodeRequest{
		ID: "n-solo", Name: "solo", BaseURL: agent.URL, AgentToken: tok, MaxConcurrent: 2,
	}); err != nil {
		t.Fatalf("register solo: %v", err)
	}

	// Magnet URI without dn -> "magnet-download"; source type inferred as magnet.
	magnetJob, _, err := hv.ctrl.CreateJob(context.Background(), controller.CreateJobRequest{
		SourceURI: "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567",
	})
	if err != nil {
		t.Fatalf("magnet CreateJob: %v", err)
	}
	if magnetJob.SourceType != domain.SourceMagnet || magnetJob.Name != "magnet-download" {
		t.Fatalf("unexpected magnet inference: %+v", magnetJob)
	}

	// Magnet with dn -> display name.
	named, _, err := hv.ctrl.CreateJob(context.Background(), controller.CreateJobRequest{
		SourceURI: "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=Some.Release.2024",
	})
	if err != nil || named.Name != "Some.Release.2024" {
		t.Fatalf("expected dn-derived name, got %+v err=%v", named, err)
	}

	// .torrent suffix inferred as torrent source.
	torrentJob, _, err := hv.ctrl.CreateJob(context.Background(), controller.CreateJobRequest{
		SourceURI: "https://example.invalid/files/thing.TORRENT",
	})
	if err != nil || torrentJob.SourceType != domain.SourceTorrent || torrentJob.Name != "thing.TORRENT" {
		t.Fatalf("unexpected .torrent inference: %+v err=%v", torrentJob, err)
	}

	// Manual placement without target id -> error.
	if _, _, err := hv.ctrl.CreateJob(context.Background(), controller.CreateJobRequest{
		SourceURI:     "http://127.0.0.1:1/x.bin",
		PlacementMode: domain.PlacementManual,
	}); err == nil {
		t.Fatalf("expected manual placement without target to fail")
	}
	// Manual placement to an unknown node id -> ErrTargetNodeNotFound.
	if _, _, err := hv.ctrl.CreateJob(context.Background(), controller.CreateJobRequest{
		SourceURI:     "http://127.0.0.1:1/x.bin",
		PlacementMode: domain.PlacementManual,
		TargetNodeID:  "does-not-exist",
	}); err == nil {
		t.Fatalf("expected unknown target node error")
	}

	// Rule-driven suite inbox destination where the executing node has no SUITE_DATA_ROOT:
	// the controller must find another node hosting it (cross-node delivery target).
	suiteRootHost := fakeAgent(t, "vault", 400<<30, 800<<30, 0)
	const tokVault = "7777777777777777777777777777777777777777777777777777777777777777"
	if _, err := hv.ctrl.RegisterNode(context.Background(), controller.RegisterNodeRequest{
		ID: "n-vault", Name: "vault", BaseURL: suiteRootHost.URL, AgentToken: tokVault,
		MaxConcurrent: 4, SuiteDataRoot: filepath.Join(hv.dir, "suite-data"),
	}); err != nil {
		t.Fatalf("register vault: %v", err)
	}
	rules, err := hv.st.ListRules()
	if err != nil {
		t.Fatalf("list rules: %v", err)
	}
	_ = rules
	if err := hv.st.UpsertRule(domain.Rule{
		ID: "rule-film", Name: "Filmes -> Matinê", Priority: 5, Enabled: true,
		MatchCategory: "filme", DestType: domain.DestSuiteInbox, SuiteApp: "matine", MaxSeedRatio: 2.5,
	}); err != nil {
		t.Fatalf("upsert rule: %v", err)
	}
	routed, _, err := hv.ctrl.CreateJob(context.Background(), controller.CreateJobRequest{
		SourceURI:     "http://127.0.0.1:1/heat.1995.mkv",
		Category:      "filme",
		PlacementMode: domain.PlacementManual,
		TargetNodeID:  "n-solo", // no SUITE_DATA_ROOT here -> delivered to n-vault
	})
	if err != nil {
		t.Fatalf("rule-routed CreateJob: %v", err)
	}
	if routed.DestType != domain.DestSuiteInbox || routed.SuiteApp != "matine" {
		t.Fatalf("expected rule to route to Matiné inbox, got %+v", routed)
	}
	if routed.MaxSeedRatio != 2.5 {
		t.Fatalf("expected rule seed ratio 2.5, got %v", routed.MaxSeedRatio)
	}
}

func TestControllerHTTPValidationAuthAndSSE(t *testing.T) {
	hv := newHarness(t, controller.Config{DemoMode: true})

	// Malformed JSON bodies must answer 400 (not panic/500).
	for _, tc := range []struct{ method, path string }{
		{http.MethodPost, "/v1/jobs"},
		{http.MethodPost, "/v1/rules"},
		{http.MethodPut, "/v1/rules/x"},
		{http.MethodPut, "/v1/settings"},
		{http.MethodPost, "/v1/nodes"},
		{http.MethodPost, "/v1/nodes/demo-homelab/heartbeat"},
		{http.MethodPost, "/v1/jobs/demo-job-linux-iso/progress"},
	} {
		resp, raw := apiDo(t, tc.method, hv.srv.URL+tc.path, "{not-json", "")
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("%s %s expected 400, got %d (%s)", tc.method, tc.path, resp.StatusCode, raw)
		}
	}

	// Query filters + list endpoints.
	if resp, _ := apiDo(t, http.MethodGet, hv.srv.URL+"/v1/jobs?state=completed", nil, ""); resp.StatusCode != http.StatusOK {
		t.Fatalf("filtered jobs list expected 200, got %d", resp.StatusCode)
	}
	if resp, _ := apiDo(t, http.MethodGet, hv.srv.URL+"/v1/rules", nil, ""); resp.StatusCode != http.StatusOK {
		t.Fatalf("rules list expected 200, got %d", resp.StatusCode)
	}
	if resp, _ := apiDo(t, http.MethodGet, hv.srv.URL+"/v1/brand", nil, ""); resp.StatusCode != http.StatusOK {
		t.Fatalf("brand expected 200, got %d", resp.StatusCode)
	}

	// Job progress callback: bad token on a known job -> 401; unknown job -> 404.
	if resp, _ := apiDo(t, http.MethodPost, hv.srv.URL+"/v1/jobs/demo-job-linux-iso/progress", domain.AgentTaskProgress{}, "bad"); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("progress with bad token expected 401, got %d", resp.StatusCode)
	}
	if resp, _ := apiDo(t, http.MethodPost, hv.srv.URL+"/v1/jobs/missing/progress", domain.AgentTaskProgress{}, "demo-homelab-agent"); resp.StatusCode != http.StatusNotFound {
		t.Fatalf("progress for missing job expected 404, got %d", resp.StatusCode)
	}

	// Register/delete a demo node over HTTP.
	regResp, rawReg := apiDo(t, http.MethodPost, hv.srv.URL+"/v1/nodes", controller.RegisterNodeRequest{
		ID: "n-http", Name: "http-node", BaseURL: "http://127.0.0.1:1", AgentToken: "abc",
	}, "")
	if regResp.StatusCode != http.StatusCreated {
		t.Fatalf("register over HTTP expected 201, got %d (%s)", regResp.StatusCode, rawReg)
	}
	if resp, _ := apiDo(t, http.MethodDelete, hv.srv.URL+"/v1/nodes/n-http", nil, ""); resp.StatusCode != http.StatusOK {
		t.Fatalf("delete node expected 200, got %d", resp.StatusCode)
	}

	// Full Pairing v2 flow to obtain a device token, then use ?token= for the SSE stream.
	_, rawSecret := apiDo(t, http.MethodPost, hv.srv.URL+"/v1/admin/pair/secret", nil, "")
	var secret pairing.SecretResponse
	if err := json.Unmarshal(rawSecret, &secret); err != nil {
		t.Fatalf("decode secret: %v (%s)", err, rawSecret)
	}
	nonce, err := pairing.GenerateNonce()
	if err != nil {
		t.Fatalf("nonce: %v", err)
	}
	code, err := pairing.ComputeVerificationCode(secret.Secret, nonce)
	if err != nil {
		t.Fatalf("code: %v", err)
	}
	_, rawClaim := apiDo(t, http.MethodPost, hv.srv.URL+"/v1/pair/claim", pairing.ClaimInput{
		Secret: secret.Secret, Device: "CLI", Platform: "linux", Nonce: nonce,
	}, "")
	var claim pairing.ClaimResponse
	if err := json.Unmarshal(rawClaim, &claim); err != nil {
		t.Fatalf("decode claim: %v", err)
	}
	if claim.Code != code {
		t.Fatalf("claim code mismatch: %s != %s", claim.Code, code)
	}
	if resp, _ := apiDo(t, http.MethodPost, hv.srv.URL+"/v1/admin/pair/approve/"+claim.RequestID, map[string]string{"role": "owner"}, ""); resp.StatusCode != 200 {
		t.Fatalf("approve expected 200, got %d", resp.StatusCode)
	}
	req, _ := http.NewRequest(http.MethodGet, hv.srv.URL+"/v1/pair/claim/"+claim.RequestID, nil)
	req.Header.Set("X-Pair-Secret", secret.Secret)
	pollResp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("poll: %v", err)
	}
	var poll pairing.PollResponse
	_ = json.NewDecoder(pollResp.Body).Decode(&poll)
	_ = pollResp.Body.Close()
	if len(poll.Token) != 64 {
		t.Fatalf("expected 64-hex device token, got %q", poll.Token)
	}

	// SSE with ?token= (EventSource cannot set headers) must stream the snapshot event.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	sseReq, _ := http.NewRequestWithContext(ctx, http.MethodGet, hv.srv.URL+"/v1/events/stream?token="+poll.Token, nil)
	sseResp, err := http.DefaultClient.Do(sseReq)
	if err != nil {
		t.Fatalf("SSE request: %v", err)
	}
	defer sseResp.Body.Close()
	if sseResp.StatusCode != http.StatusOK {
		t.Fatalf("SSE expected 200, got %d", sseResp.StatusCode)
	}
	buf := make([]byte, 512)
	n, _ := sseResp.Body.Read(buf)
	if !strings.Contains(string(buf[:n]), "event: snapshot") {
		t.Fatalf("expected SSE snapshot frame, got %q", string(buf[:n]))
	}
	cancel()

	// Non-flushable ResponseWriter must be rejected with 500 by the SSE handler.
	rec := &plainResponseWriter{header: http.Header{}}
	streamReq := httptest.NewRequest(http.MethodGet, "/v1/events/stream", nil)
	streamReq.RemoteAddr = "127.0.0.1:54321"
	hv.h.ServeHTTP(rec, streamReq)
	if rec.status != http.StatusInternalServerError {
		t.Fatalf("expected 500 for non-flushing SSE writer, got %d", rec.status)
	}

	// Store failures must surface as 500 without panicking.
	if err := hv.st.Close(); err != nil {
		t.Fatalf("close store: %v", err)
	}
	broken, err := controller.New(controller.Config{ServerName: "broken"}, hv.st, mustPairing(t, hv.dir))
	if err != nil {
		t.Fatalf("controller.New with closed store: %v", err)
	}
	h2, err := broken.Handler()
	if err != nil {
		t.Fatalf("handler with closed store: %v", err)
	}
	srv2 := httptest.NewServer(h2)
	defer srv2.Close()
	for _, path := range []string{"/v1/nodes", "/v1/jobs", "/v1/rules", "/v1/settings"} {
		if resp, _ := apiDo(t, http.MethodGet, srv2.URL+path, nil, ""); resp.StatusCode != http.StatusInternalServerError {
			t.Fatalf("GET %s on closed store expected 500, got %d", path, resp.StatusCode)
		}
	}
}

func TestDemoModeAndBackgroundLoops(t *testing.T) {
	t.Setenv("DEMO_MODE", "true")
	if !controller.IsDemoMode() {
		t.Fatalf("expected IsDemoMode true for DEMO_MODE=true")
	}
	t.Setenv("DEMO_MODE", "no")
	if controller.IsDemoMode() {
		t.Fatalf("expected IsDemoMode false for DEMO_MODE=no")
	}

	hv := newHarness(t, controller.Config{DemoMode: true, PollInterval: 10 * time.Millisecond})
	ctx, cancel := context.WithCancel(context.Background())
	hv.ctrl.StartBackground(ctx)
	time.Sleep(40 * time.Millisecond)
	hv.ctrl.RefreshAllNodes(context.Background())
	cancel()

	nodes, err := hv.st.ListNodes()
	if err != nil || len(nodes) != 2 {
		t.Fatalf("expected 2 seeded demo nodes, got %d err=%v", len(nodes), err)
	}

	// SSE broadcaster must fan out events to subscribers without blocking.
	ch, unsub := hv.ctrl.SubscribeSSE()
	_, _, err = hv.ctrl.CreateJob(context.Background(), controller.CreateJobRequest{
		SourceURI: "http://127.0.0.1:1/demo-iso.iso", Category: "iso",
	})
	if err != nil {
		t.Fatalf("demo CreateJob: %v", err)
	}
	select {
	case ev := <-ch:
		if ev.Type == "" {
			t.Fatalf("expected non-empty SSE event type")
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for SSE broadcast")
	}
	unsub()
}

func mustPairing(t *testing.T, dir string) *pairing.Server {
	t.Helper()
	srv, err := pairing.NewServer(pairing.ServerOptions{DevicesFile: filepath.Join(dir, "devices-2.json")})
	if err != nil {
		t.Fatalf("pairing.NewServer: %v", err)
	}
	return srv
}

// plainResponseWriter implements http.ResponseWriter without http.Flusher on purpose.
type plainResponseWriter struct {
	header http.Header
	status int
	body   []byte
}

func (w *plainResponseWriter) Header() http.Header { return w.header }
func (w *plainResponseWriter) Write(p []byte) (int, error) {
	w.body = append(w.body, p...)
	return len(p), nil
}
func (w *plainResponseWriter) WriteHeader(status int) { w.status = status }

// TestMain keeps the temporary directory cleanup for os.MkdirAll calls used by tests.
func TestMain(m *testing.M) {
	code := m.Run()
	os.Exit(code)
}
