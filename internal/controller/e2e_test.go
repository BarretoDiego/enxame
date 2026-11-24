package controller_test

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/selfstream-hub/enxame/internal/brand"
	"github.com/selfstream-hub/enxame/internal/controller"
	"github.com/selfstream-hub/enxame/internal/domain"
	"github.com/selfstream-hub/enxame/internal/engine"
	"github.com/selfstream-hub/enxame/internal/nodeagent"
	"github.com/selfstream-hub/enxame/internal/store"
	"github.com/selfstream-hub/kit-go/discovery"
	"github.com/selfstream-hub/kit-go/pairing"
)

// TestPairingFixturesConformance verifies kit-go Pairing v2 & Tailscale/Headscale dynamic suffix
// against the official suite-wide JSON fixtures in packages/suite-kit/conformance/fixtures/.
func TestPairingFixturesConformance(t *testing.T) {
	fixturePath := filepath.Join("..", "..", "..", "..", "packages", "suite-kit", "conformance", "fixtures", "pairing-vectors.json")
	raw, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Skipf("suite-kit fixtures not present at %s: %v", fixturePath, err)
	}
	var fixtures struct {
		VerificationCodes []struct {
			ID           string `json:"id"`
			Secret       string `json:"secret"`
			Nonce        string `json:"nonce"`
			ExpectedCode string `json:"expectedCode"`
		} `json:"verificationCodes"`
		TokenHashing struct {
			Token          string `json:"token"`
			ExpectedSHA256 string `json:"expectedSha256"`
		} `json:"tokenHashing"`
		TailscaleStatus struct {
			TailscaleEasy struct {
				Input    json.RawMessage `json:"input"`
				Expected struct {
					Mode           string `json:"mode"`
					MagicDNSSuffix string `json:"magicDnsSuffix"`
				} `json:"expected"`
			} `json:"tailscaleEasy"`
			HeadscaleSelfHosted struct {
				Input    json.RawMessage `json:"input"`
				Expected struct {
					Mode           string `json:"mode"`
					MagicDNSSuffix string `json:"magicDnsSuffix"`
				} `json:"expected"`
			} `json:"headscaleSelfHosted"`
		} `json:"tailscaleStatus"`
	}
	if err := json.Unmarshal(raw, &fixtures); err != nil {
		t.Fatalf("parse pairing-vectors.json: %v", err)
	}

	for _, vc := range fixtures.VerificationCodes {
		got, err := pairing.ComputeVerificationCode(vc.Secret, vc.Nonce)
		if err != nil || got != vc.ExpectedCode {
			t.Fatalf("vector %s: got=%q err=%v want=%q", vc.ID, got, err, vc.ExpectedCode)
		}
	}
	if got := pairing.SHA256Hex(fixtures.TokenHashing.Token); got != fixtures.TokenHashing.ExpectedSHA256 {
		t.Fatalf("token hash mismatch: got %s want %s", got, fixtures.TokenHashing.ExpectedSHA256)
	}

	// Dynamic MagicDNSSuffix for both Tailscale Easy and Headscale Self-Hosted
	for name, tc := range map[string]struct {
		raw      []byte
		wantMode string
		wantSuf  string
	}{
		"tailscale": {fixtures.TailscaleStatus.TailscaleEasy.Input, fixtures.TailscaleStatus.TailscaleEasy.Expected.Mode, fixtures.TailscaleStatus.TailscaleEasy.Expected.MagicDNSSuffix},
		"headscale": {fixtures.TailscaleStatus.HeadscaleSelfHosted.Input, fixtures.TailscaleStatus.HeadscaleSelfHosted.Expected.Mode, fixtures.TailscaleStatus.HeadscaleSelfHosted.Expected.MagicDNSSuffix},
	} {
		cli := discovery.NewClient(discovery.ClientOptions{
			ExecTailscaleStatus: func(context.Context) ([]byte, error) { return tc.raw, nil },
		})
		mesh := controller.DetectMeshInfo(context.Background(), cli, "", brand.Current.ControllerTailscalePort)
		if string(mesh.Mode) != tc.wantMode || mesh.MagicDNSSuffix != tc.wantSuf {
			t.Fatalf("%s mesh detection mismatch: got mode=%s suffix=%s", name, mesh.Mode, mesh.MagicDNSSuffix)
		}
		if len(mesh.PublicURLs) == 0 || !strings.Contains(mesh.PublicURLs[0], tc.wantSuf) {
			t.Fatalf("%s expected dynamic public URL with suffix %s, got %v", name, tc.wantSuf, mesh.PublicURLs)
		}
	}
}

// TestAuthAndPairingLifecycle verifies full Pairing v2 auth, revocation, and remote X-Forwarded-For enforcement.
func TestAuthAndPairingLifecycle(t *testing.T) {
	dir := t.TempDir()
	st, err := store.Open(filepath.Join(dir, "enxame.sqlite"))
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer st.Close()
	pairSrv, err := pairing.NewServer(pairing.ServerOptions{DevicesFile: filepath.Join(dir, "devices.json")})
	if err != nil {
		t.Fatalf("pairing server: %v", err)
	}
	ctrl, err := controller.New(controller.Config{
		ServerName: "TestLab",
		DataDir:    dir,
		DemoMode:   true,
	}, st, pairSrv)
	if err != nil {
		t.Fatalf("controller: %v", err)
	}
	defer ctrl.Close()

	h, err := ctrl.Handler()
	if err != nil {
		t.Fatalf("handler: %v", err)
	}
	ts := httptest.NewServer(h)
	defer ts.Close()

	// 1. /.well-known/suite-service.json and /healthz
	resp, err := http.Get(ts.URL + "/.well-known/suite-service.json")
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("manifest fetch failed: %v status=%d", err, resp.StatusCode)
	}
	var manifest discovery.ServiceManifest
	_ = json.NewDecoder(resp.Body).Decode(&manifest)
	_ = resp.Body.Close()
	if manifest.App != brand.Current.Slug || manifest.Pairing.Version != 2 {
		t.Fatalf("unexpected manifest: %+v", manifest)
	}

	// 2. GET /v1/pair without Bearer -> 401
	resp, _ = http.Get(ts.URL + "/v1/pair")
	if resp.StatusCode != 401 {
		t.Fatalf("expected 401 on /v1/pair without Bearer, got %d", resp.StatusCode)
	}
	_ = resp.Body.Close()

	// 3. Remote request (simulated via X-Forwarded-For behind tailscale serve) to /v1/jobs without Bearer -> 401
	req, _ := http.NewRequest(http.MethodGet, ts.URL+"/v1/jobs", nil)
	req.Header.Set("X-Forwarded-For", "100.64.0.99")
	resp, _ = ts.Client().Do(req)
	if resp.StatusCode != 401 {
		t.Fatalf("expected 401 on remote /v1/jobs without Bearer, got %d", resp.StatusCode)
	}
	_ = resp.Body.Close()

	// 4. Full Pairing v2: secret -> claim -> approve -> poll -> ack -> authorized remote call -> revoke -> 401
	secResp, _ := http.Post(ts.URL+"/v1/admin/pair/secret", "application/json", nil)
	var secBody pairing.SecretResponse
	_ = json.NewDecoder(secResp.Body).Decode(&secBody)
	_ = secResp.Body.Close()

	nonce, _ := pairing.GenerateNonce()
	expectedCode, _ := pairing.ComputeVerificationCode(secBody.Secret, nonce)
	claimPayload, _ := json.Marshal(pairing.ClaimInput{
		Secret:   secBody.Secret,
		Device:   "Galaxy S24",
		Platform: "android",
		Nonce:    nonce,
	})
	claimResp, _ := http.Post(ts.URL+"/v1/pair/claim", "application/json", bytes.NewReader(claimPayload))
	var claimBody pairing.ClaimResponse
	_ = json.NewDecoder(claimResp.Body).Decode(&claimBody)
	_ = claimResp.Body.Close()
	if claimBody.Code != expectedCode {
		t.Fatalf("code mismatch: got %s want %s", claimBody.Code, expectedCode)
	}

	appResp, _ := http.Post(ts.URL+"/v1/admin/pair/approve/"+claimBody.RequestID, "application/json", strings.NewReader(`{"role":"owner"}`))
	if appResp.StatusCode != 200 {
		t.Fatalf("approve failed: HTTP %d", appResp.StatusCode)
	}
	_ = appResp.Body.Close()

	pollReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/v1/pair/claim/"+claimBody.RequestID, nil)
	pollReq.Header.Set("X-Pair-Secret", secBody.Secret)
	pollResp, _ := ts.Client().Do(pollReq)
	var pollBody pairing.PollResponse
	_ = json.NewDecoder(pollResp.Body).Decode(&pollBody)
	_ = pollResp.Body.Close()
	if pollBody.Status != pairing.ClaimApproved || len(pollBody.Token) != 64 {
		t.Fatalf("unexpected poll result: %+v", pollBody)
	}

	ackReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/v1/pair/claim/"+claimBody.RequestID+"/ack", nil)
	ackReq.Header.Set("X-Pair-Secret", secBody.Secret)
	ackResp, _ := ts.Client().Do(ackReq)
	_ = ackResp.Body.Close()

	// Now remote call with Bearer succeeds
	authReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/v1/jobs", nil)
	authReq.Header.Set("X-Forwarded-For", "100.64.0.99")
	authReq.Header.Set("Authorization", "Bearer "+pollBody.Token)
	authResp, _ := ts.Client().Do(authReq)
	if authResp.StatusCode != 200 {
		t.Fatalf("expected 200 for paired remote request, got %d", authResp.StatusCode)
	}
	_ = authResp.Body.Close()

	// Revoke device -> immediately 401
	revReq, _ := http.NewRequest(http.MethodDelete, ts.URL+"/v1/admin/devices/"+pollBody.DeviceID, nil)
	revResp, _ := ts.Client().Do(revReq)
	_ = revResp.Body.Close()

	revokedReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/v1/jobs", nil)
	revokedReq.Header.Set("X-Forwarded-For", "100.64.0.99")
	revokedReq.Header.Set("Authorization", "Bearer "+pollBody.Token)
	revokedResp, _ := ts.Client().Do(revokedReq)
	if revokedResp.StatusCode != 401 {
		t.Fatalf("expected 401 after revocation, got %d", revokedResp.StatusCode)
	}
	_ = revokedResp.Body.Close()
}

// TestE2ETwoLocalAgentsHTTPAndTorrent runs a full end-to-end mesh scenario with:
// - 1 controller (enxame-server) with SQLite + SSE
// - 2 real local node agents (enxame-node) listening on distinct local ports
// - Real local HTTP download delegated to Agent 2 -> cross-node SHA-256 verified transfer into Agent 1's Matinê suite inbox
// - Real locally-built .torrent + local BEP 3 HTTP tracker + TCP Peer Seeder -> fan-out download across BOTH agents simultaneously
func TestE2ETwoLocalAgentsHTTPAndTorrent(t *testing.T) {
	rootTmp := t.TempDir()

	// 1. Start Controller
	ctrlDir := filepath.Join(rootTmp, "controller")
	st, err := store.Open(filepath.Join(ctrlDir, "enxame.sqlite"))
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()
	pairSrv, err := pairing.NewServer(pairing.ServerOptions{DevicesFile: filepath.Join(ctrlDir, "devices.json")})
	if err != nil {
		t.Fatalf("pairing: %v", err)
	}
	ctrl, err := controller.New(controller.Config{
		ServerName: "E2E-Lab",
		DataDir:    ctrlDir,
	}, st, pairSrv)
	if err != nil {
		t.Fatalf("new controller: %v", err)
	}
	defer ctrl.Close()

	ctrlHandler, err := ctrl.Handler()
	if err != nil {
		t.Fatalf("ctrl handler: %v", err)
	}
	ctrlSrv := httptest.NewServer(ctrlHandler)
	defer ctrlSrv.Close()
	ctrl.SetCallbackBaseURL(ctrlSrv.URL)

	// 2. Start 2 local enxame-node agents on different ports with distinct per-node tokens
	suiteDataRoot := filepath.Join(rootTmp, "suite-data")
	agent1Token := "1111111111111111111111111111111111111111111111111111111111111111"
	agent2Token := "2222222222222222222222222222222222222222222222222222222222222222"

	agent1, err := nodeagent.New(nodeagent.Config{
		NodeID:          "node-homelab",
		Name:            "homelab",
		DataDir:         filepath.Join(rootTmp, "agent1-data"),
		DownloadDir:     filepath.Join(rootTmp, "agent1-dl"),
		TempDir:         filepath.Join(rootTmp, "agent1-tmp"),
		SuiteDataRoot:   suiteDataRoot,
		MaxConcurrent:   4,
		Tags:            []string{"homelab", "storage"},
		ControllerToken: agent1Token,
	})
	if err != nil {
		t.Fatalf("agent1 init: %v", err)
	}
	defer agent1.Close()
	agent1Srv := httptest.NewServer(agent1.Handler())
	defer agent1Srv.Close()

	agent2, err := nodeagent.New(nodeagent.Config{
		NodeID:          "node-rpi",
		Name:            "rpi",
		DataDir:         filepath.Join(rootTmp, "agent2-data"),
		DownloadDir:     filepath.Join(rootTmp, "agent2-dl"),
		TempDir:         filepath.Join(rootTmp, "agent2-tmp"),
		MaxConcurrent:   3,
		Tags:            []string{"arm64"},
		ControllerToken: agent2Token,
	})
	if err != nil {
		t.Fatalf("agent2 init: %v", err)
	}
	defer agent2.Close()
	agent2Srv := httptest.NewServer(agent2.Handler())
	defer agent2Srv.Close()

	// Verify agent rejects unauthenticated requests!
	unauthResp, err := http.Get(agent1Srv.URL + "/agent/v1/status")
	if err != nil || unauthResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("agent1 must reject unauthenticated status call, got %v %v", unauthResp, err)
	}
	_ = unauthResp.Body.Close()

	// Register both agents on controller
	reg1, err := ctrl.RegisterNode(context.Background(), controller.RegisterNodeRequest{
		ID:            "node-homelab",
		Name:          "homelab",
		BaseURL:       agent1Srv.URL,
		AgentToken:    agent1Token,
		MaxConcurrent: 4,
		Tags:          []string{"homelab", "storage"},
		SuiteDataRoot: suiteDataRoot,
	})
	if err != nil || reg1.Node.Status != domain.NodeOnline {
		t.Fatalf("register agent1 failed: %+v err=%v", reg1, err)
	}
	reg2, err := ctrl.RegisterNode(context.Background(), controller.RegisterNodeRequest{
		ID:            "node-rpi",
		Name:          "rpi",
		BaseURL:       agent2Srv.URL,
		AgentToken:    agent2Token,
		MaxConcurrent: 3,
		Tags:          []string{"arm64"},
	})
	if err != nil || reg2.Node.Status != domain.NodeOnline {
		t.Fatalf("register agent2 failed: %+v err=%v", reg2, err)
	}

	// Verify SSE stream connects and sends initial snapshot
	sseCtx, sseCancel := context.WithCancel(context.Background())
	defer sseCancel()
	sseReq, _ := http.NewRequestWithContext(sseCtx, http.MethodGet, ctrlSrv.URL+"/v1/events/stream", nil)
	sseResp, err := ctrlSrv.Client().Do(sseReq)
	if err != nil || sseResp.StatusCode != 200 {
		t.Fatalf("SSE stream failed: %v", err)
	}
	defer sseResp.Body.Close()
	sseLine, _ := bufio.NewReader(sseResp.Body).ReadString('\n')
	if !strings.Contains(sseLine, "event: snapshot") {
		t.Fatalf("expected SSE snapshot header, got %q", sseLine)
	}

	// Add rule: category "filme" -> Matinê suite inbox
	if err := st.UpsertRule(domain.Rule{
		ID:            "rule-matine",
		Name:          "Filmes -> Matinê Inbox",
		Priority:      10,
		Enabled:       true,
		MatchCategory: "filme",
		DestType:      domain.DestSuiteInbox,
		SuiteApp:      "matine",
	}); err != nil {
		t.Fatalf("upsert rule: %v", err)
	}

	// 3. SCENARIO A: Local HTTP download on Agent 2 -> Cross-node transfer to Agent 1's Matinê suite inbox
	httpPayload := make([]byte, 64*1024)
	_, _ = rand.Read(httpPayload)
	fileServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.ServeContent(w, r, "solaris-1972.mkv", time.Now(), bytes.NewReader(httpPayload))
	}))
	defer fileServer.Close()

	httpJob, _, err := ctrl.CreateJob(context.Background(), controller.CreateJobRequest{
		SourceType:    domain.SourceHTTP,
		SourceURI:     fileServer.URL + "/solaris-1972.mkv",
		Name:          "solaris-1972.mkv",
		Category:      "filme",
		PlacementMode: domain.PlacementManual,
		TargetNodeID:  "node-rpi", // rpi downloads, then transfers to homelab's SUITE_DATA_ROOT/cinemateca/inbox!
	})
	if err != nil {
		t.Fatalf("create HTTP job failed: %v", err)
	}

	completedHTTP := waitForJobState(t, st, httpJob.ID, domain.JobCompleted, 10*time.Second)
	wantInboxFile := filepath.Join(suiteDataRoot, "cinemateca", "inbox", "solaris-1972.mkv")
	if completedHTTP.FinalPath != wantInboxFile {
		t.Fatalf("expected finalPath=%s, got %s", wantInboxFile, completedHTTP.FinalPath)
	}
	gotHTTPBytes, err := os.ReadFile(wantInboxFile)
	if err != nil || !bytes.Equal(gotHTTPBytes, httpPayload) {
		t.Fatalf("HTTP cross-node inbox file mismatch: err=%v len=%d", err, len(gotHTTPBytes))
	}

	// 4. SCENARIO B: Local .torrent + Local BEP 3 Tracker + Peer Seeder -> Fan-out across BOTH agents!
	btPayload := make([]byte, 80*1024)
	_, _ = rand.Read(btPayload)
	seedFile := filepath.Join(rootTmp, "swarm-release.iso")
	if err := os.WriteFile(seedFile, btPayload, 0o640); err != nil {
		t.Fatalf("write seed iso: %v", err)
	}

	trackerSrv := httptest.NewServer(engine.NewLocalTracker())
	defer trackerSrv.Close()

	torrentBytes, meta, err := engine.BuildSingleFileTorrent(seedFile, 16*1024, []string{trackerSrv.URL + "/announce"}, nil)
	if err != nil {
		t.Fatalf("build torrent: %v", err)
	}
	seeder, err := engine.StartPeerSeeder("127.0.0.1:0", meta, btPayload, 0)
	if err != nil {
		t.Fatalf("start peer seeder: %v", err)
	}
	defer seeder.Close()

	if _, _, err := engine.AnnounceHTTP(context.Background(), trackerSrv.Client(), trackerSrv.URL+"/announce", engine.AnnounceParams{
		InfoHash: meta.InfoHash,
		PeerID:   seeder.PeerID(),
		Port:     seeder.Addr().Port,
		Left:     0,
		Event:    "started",
	}); err != nil {
		t.Fatalf("seeder announce: %v", err)
	}

	zeroRatio := 0.0
	parentJob, childJobs, err := ctrl.CreateJob(context.Background(), controller.CreateJobRequest{
		SourceType:    domain.SourceTorrent,
		TorrentB64:    base64.StdEncoding.EncodeToString(torrentBytes),
		Name:          "swarm-release.iso",
		PlacementMode: domain.PlacementFanout,
		DestType:      domain.DestLocal,
		MaxSeedRatio:  &zeroRatio,
	})
	if err != nil {
		t.Fatalf("create fanout torrent job failed: %v", err)
	}
	if len(childJobs) != 2 {
		t.Fatalf("expected 2 fanout child jobs, got %d", len(childJobs))
	}

	completedParent := waitForJobState(t, st, parentJob.ID, domain.JobCompleted, 15*time.Second)
	if completedParent.Progress < 0.99 {
		t.Fatalf("expected parent fanout progress ~1.0, got %.2f", completedParent.Progress)
	}

	for _, ch := range childJobs {
		doneCh, err := st.GetJob(ch.ID)
		if err != nil || doneCh.State != domain.JobCompleted {
			t.Fatalf("child job %s not completed: %+v err=%v", ch.ID, doneCh, err)
		}
		gotBT, err := os.ReadFile(doneCh.FinalPath)
		if err != nil || !bytes.Equal(gotBT, btPayload) {
			t.Fatalf("child job %s file mismatch at %s", ch.ID, doneCh.FinalPath)
		}
	}

	// 5. Verify Settings update + Maintenance cleanup propagate to both agents
	settings := domain.DefaultSettings()
	settings.GlobalMaxDownBps = 10 * 1024 * 1024
	if _, err := ctrl.UpdateSettings(context.Background(), settings); err != nil {
		t.Fatalf("update settings: %v", err)
	}
	cleanupRes := ctrl.TriggerCleanup(context.Background())
	if cleanupRes["nodesNotified"] != 2 {
		t.Fatalf("expected 2 nodes notified for cleanup, got %+v", cleanupRes)
	}

	// 6. Exercise Controller REST endpoints (nodes, rules, jobs, pause/resume/cancel, settings, brand, mesh, SPA)
	apiReq := func(method, path string, body any, token string) *http.Response {
		var rdr *bytes.Reader
		if body != nil {
			jb, _ := json.Marshal(body)
			rdr = bytes.NewReader(jb)
		} else {
			rdr = bytes.NewReader(nil)
		}
		req, _ := http.NewRequest(method, ctrlSrv.URL+path, rdr)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		res, err := ctrlSrv.Client().Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		return res
	}

	for _, ep := range []string{"/v1/brand", "/v1/mesh/info", "/v1/nodes", "/v1/jobs", "/v1/jobs/" + httpJob.ID, "/v1/rules", "/v1/settings", "/"} {
		r := apiReq(http.MethodGet, ep, nil, "")
		if r.StatusCode != 200 {
			t.Fatalf("GET %s expected 200, got %d", ep, r.StatusCode)
		}
		_ = r.Body.Close()
	}

	// Heartbeat endpoint with valid & invalid token
	hbOK := apiReq(http.MethodPost, "/v1/nodes/node-homelab/heartbeat", domain.NodeCapacity{
		Name: "homelab", Engine: "native", FreeBytes: 50 << 30, TotalBytes: 100 << 30, MaxConcurrent: 4,
	}, reg1.HeartbeatToken)
	if hbOK.StatusCode != 200 {
		t.Fatalf("valid heartbeat expected 200, got %d", hbOK.StatusCode)
	}
	_ = hbOK.Body.Close()

	hbBad := apiReq(http.MethodPost, "/v1/nodes/node-homelab/heartbeat", domain.NodeCapacity{}, "bad-token")
	if hbBad.StatusCode != http.StatusUnauthorized {
		t.Fatalf("invalid heartbeat expected 401, got %d", hbBad.StatusCode)
	}
	_ = hbBad.Body.Close()

	// Refresh node + Register & Delete temp node via HTTP
	refR := apiReq(http.MethodPost, "/v1/nodes/node-homelab/refresh", nil, "")
	if refR.StatusCode != 200 {
		t.Fatalf("refresh node expected 200, got %d", refR.StatusCode)
	}
	_ = refR.Body.Close()

	regTemp := apiReq(http.MethodPost, "/v1/nodes", controller.RegisterNodeRequest{
		ID: "node-temp", Name: "temp", BaseURL: agent2Srv.URL, AgentToken: agent2Token,
	}, "")
	if regTemp.StatusCode != http.StatusCreated {
		t.Fatalf("register temp node expected 201, got %d", regTemp.StatusCode)
	}
	_ = regTemp.Body.Close()
	delTemp := apiReq(http.MethodDelete, "/v1/nodes/node-temp", nil, "")
	if delTemp.StatusCode != 200 {
		t.Fatalf("delete temp node expected 200, got %d", delTemp.StatusCode)
	}
	_ = delTemp.Body.Close()

	// Rules CRUD via HTTP
	crRule := apiReq(http.MethodPost, "/v1/rules", domain.Rule{
		ID: "rule-http", Name: "Books", Priority: 25, Enabled: true, MatchExt: ".epub", DestType: domain.DestSuiteInbox, SuiteApp: "lume-books",
	}, "")
	if crRule.StatusCode != http.StatusCreated {
		t.Fatalf("create rule expected 201, got %d", crRule.StatusCode)
	}
	_ = crRule.Body.Close()
	upRule := apiReq(http.MethodPut, "/v1/rules/rule-http", domain.Rule{
		Name: "Books Updated", Priority: 20, Enabled: true, MatchExt: ".epub,.pdf", DestType: domain.DestSuiteInbox, SuiteApp: "lume-books",
	}, "")
	if upRule.StatusCode != 200 {
		t.Fatalf("update rule expected 200, got %d", upRule.StatusCode)
	}
	_ = upRule.Body.Close()
	delRule := apiReq(http.MethodDelete, "/v1/rules/rule-http", nil, "")
	if delRule.StatusCode != 200 {
		t.Fatalf("delete rule expected 200, got %d", delRule.StatusCode)
	}
	_ = delRule.Body.Close()

	// Settings PUT + Maintenance cleanup via HTTP
	putSet := apiReq(http.MethodPut, "/v1/settings", settings, "")
	if putSet.StatusCode != 200 {
		t.Fatalf("put settings expected 200, got %d", putSet.StatusCode)
	}
	_ = putSet.Body.Close()
	cln := apiReq(http.MethodPost, "/v1/maintenance/cleanup", nil, "")
	if cln.StatusCode != 200 {
		t.Fatalf("cleanup expected 200, got %d", cln.StatusCode)
	}
	_ = cln.Body.Close()

	// Create job via HTTP -> Pause -> Resume -> Cancel -> Delete
	cj := apiReq(http.MethodPost, "/v1/jobs", controller.CreateJobRequest{
		SourceType: domain.SourceHTTP, SourceURI: fileServer.URL + "/solaris-1972.mkv", Name: "pause-test.bin", DestType: domain.DestLocal,
	}, "")
	if cj.StatusCode != http.StatusCreated {
		t.Fatalf("create job HTTP expected 201, got %d", cj.StatusCode)
	}
	var cjOut struct {
		Job domain.Job `json:"job"`
	}
	_ = json.NewDecoder(cj.Body).Decode(&cjOut)
	_ = cj.Body.Close()

	for _, action := range []string{"pause", "resume", "cancel"} {
		ar := apiReq(http.MethodPost, "/v1/jobs/"+cjOut.Job.ID+"/"+action, nil, "")
		if ar.StatusCode != 200 {
			t.Fatalf("%s job expected 200, got %d", action, ar.StatusCode)
		}
		_ = ar.Body.Close()
	}
	dj := apiReq(http.MethodDelete, "/v1/jobs/"+cjOut.Job.ID, nil, "")
	if dj.StatusCode != 200 {
		t.Fatalf("delete job expected 200, got %d", dj.StatusCode)
	}
	_ = dj.Body.Close()

	// Exercise error branches & RefreshAllNodes
	ctrl.RefreshAllNodes(context.Background())
	for _, tc := range []struct {
		method string
		path   string
		body   any
		want   int
	}{
		{http.MethodGet, "/v1/jobs/missing", nil, 404},
		{http.MethodPost, "/v1/jobs/missing/pause", nil, 404},
		{http.MethodPost, "/v1/jobs/missing/resume", nil, 404},
		{http.MethodPost, "/v1/jobs/missing/cancel", nil, 404},
		{http.MethodDelete, "/v1/jobs/missing", nil, 404},
		{http.MethodDelete, "/v1/nodes/missing", nil, 404},
		{http.MethodPost, "/v1/nodes/missing/refresh", nil, 404},
		{http.MethodDelete, "/v1/rules/missing", nil, 404},
		{http.MethodPost, "/v1/jobs", controller.CreateJobRequest{}, 400},
		{http.MethodPost, "/v1/nodes", controller.RegisterNodeRequest{Name: "x"}, 400},
		{http.MethodPost, "/v1/rules", domain.Rule{}, 400},
		{http.MethodPost, "/v1/jobs/" + httpJob.ID + "/progress", domain.AgentTaskProgress{State: domain.JobCompleted}, 401},
		{http.MethodGet, "/v1/unknown-endpoint", nil, 404},
	} {
		r := apiReq(tc.method, tc.path, tc.body, "")
		if r.StatusCode != tc.want {
			t.Fatalf("%s %s expected %d, got %d", tc.method, tc.path, tc.want, r.StatusCode)
		}
		_ = r.Body.Close()
	}
}

func waitForJobState(t *testing.T, st *store.Store, jobID string, want domain.JobState, timeout time.Duration) domain.Job {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		j, err := st.GetJob(jobID)
		if err == nil {
			if j.State == want {
				return j
			}
			if j.State == domain.JobFailed {
				t.Fatalf("job %s failed unexpectedly: %s", jobID, j.ErrorMsg)
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	j, _ := st.GetJob(jobID)
	t.Fatalf("timed out waiting for job %s to reach %s (last state: %s, err: %s)", jobID, want, j.State, j.ErrorMsg)
	return domain.Job{}
}
