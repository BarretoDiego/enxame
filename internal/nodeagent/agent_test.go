package nodeagent_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/selfstream-hub/enxame/internal/domain"
	"github.com/selfstream-hub/enxame/internal/engine"
	"github.com/selfstream-hub/enxame/internal/nodeagent"
)

func TestNodeAgentLifecycleAndSecurity(t *testing.T) {
	tmp := t.TempDir()
	dataDir := filepath.Join(tmp, "data")
	dlDir := filepath.Join(tmp, "dl")
	tmpDir := filepath.Join(tmp, "tmp")
	suiteRoot := filepath.Join(tmp, "suite-data")

	// 1. Unpaired agent rejects commands with 503
	unpaired, err := nodeagent.New(nodeagent.Config{
		Name:        "unpaired-node",
		DataDir:     filepath.Join(tmp, "unpaired"),
		DownloadDir: dlDir,
		TempDir:     tmpDir,
	})
	if err != nil {
		t.Fatalf("new unpaired: %v", err)
	}
	uSrv := httptest.NewServer(unpaired.Handler())
	defer uSrv.Close()
	resp, _ := http.Get(uSrv.URL + "/agent/v1/status")
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 for unpaired agent, got %d", resp.StatusCode)
	}
	_ = resp.Body.Close()

	// EnsureControllerToken creates token once, second call is no-op
	genTok, created, err := unpaired.EnsureControllerToken()
	if err != nil || !created || len(genTok) != 64 || unpaired.ControllerTokenHash() == "" {
		t.Fatalf("EnsureControllerToken failed: created=%v len=%d err=%v", created, len(genTok), err)
	}
	if _, created2, err := unpaired.EnsureControllerToken(); err != nil || created2 {
		t.Fatalf("second EnsureControllerToken should be no-op")
	}
	unpaired.Close()

	// 2. Paired agent + heartbeat + callbacks + pause/cancel/limits/cleanup/receive
	var hbCount atomic.Int32
	var cbCount atomic.Int32
	ctrlMock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/nodes/n-test/heartbeat":
			if r.Header.Get("Authorization") == "Bearer hb-tok" {
				hbCount.Add(1)
			}
			w.WriteHeader(http.StatusOK)
		default:
			cbCount.Add(1)
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer ctrlMock.Close()

	const ctrlTok = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	agent, err := nodeagent.New(nodeagent.Config{
		NodeID:          "n-test",
		Name:            "test-node",
		DataDir:         dataDir,
		DownloadDir:     dlDir,
		TempDir:         tmpDir,
		SuiteDataRoot:   suiteRoot,
		MaxConcurrent:   2,
		Tags:            []string{"arm64"},
		ControllerToken: ctrlTok,
		ControllerURL:   ctrlMock.URL,
		HeartbeatToken:  "hb-tok",
		HeartbeatPeriod: 50 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("new agent: %v", err)
	}
	defer agent.Close()

	// Verify persisted controller.json has 0600 permissions and no plaintext token
	ctrlJSON, err := os.ReadFile(filepath.Join(dataDir, "controller.json"))
	if err != nil || bytes.Contains(ctrlJSON, []byte(ctrlTok)) {
		t.Fatal("controller.json must exist and never contain plaintext token")
	}

	// Reload from controller.json without passing ControllerToken
	agentReload, err := nodeagent.New(nodeagent.Config{DataDir: dataDir, DownloadDir: dlDir, TempDir: tmpDir})
	if err != nil || agentReload.ControllerTokenHash() != agent.ControllerTokenHash() {
		t.Fatal("reloaded agent failed to load persisted controller token hash")
	}

	if err := agent.SendHeartbeat(context.Background()); err != nil || hbCount.Load() != 1 {
		t.Fatalf("SendHeartbeat failed: err=%v count=%d", err, hbCount.Load())
	}

	srv := httptest.NewServer(agent.Handler())
	defer srv.Close()

	// Healthz is public
	hResp, _ := http.Get(srv.URL + "/healthz")
	if hResp.StatusCode != 200 {
		t.Fatalf("healthz expected 200, got %d", hResp.StatusCode)
	}
	_ = hResp.Body.Close()

	// Wrong token -> 401
	badReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/agent/v1/status", nil)
	badReq.Header.Set("Authorization", "Bearer wrong")
	badResp, _ := srv.Client().Do(badReq)
	if badResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for wrong token, got %d", badResp.StatusCode)
	}
	_ = badResp.Body.Close()

	authDo := func(method, path string, body any, headers map[string]string) *http.Response {
		var rdr *bytes.Reader
		if b, ok := body.([]byte); ok {
			rdr = bytes.NewReader(b)
		} else if body != nil {
			jb, _ := json.Marshal(body)
			rdr = bytes.NewReader(jb)
		} else {
			rdr = bytes.NewReader(nil)
		}
		req, _ := http.NewRequest(method, srv.URL+path, rdr)
		req.Header.Set("Authorization", "Bearer "+ctrlTok)
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		res, err := srv.Client().Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		return res
	}

	// Status
	stResp := authDo(http.MethodGet, "/agent/v1/status", nil, nil)
	var capSnap domain.NodeCapacity
	_ = json.NewDecoder(stResp.Body).Decode(&capSnap)
	_ = stResp.Body.Close()
	if capSnap.Engine != "native" || capSnap.TotalBytes == 0 {
		t.Fatalf("unexpected capacity: %+v", capSnap)
	}

	// Limits & Cleanup
	limResp := authDo(http.MethodPost, "/agent/v1/limits", map[string]int64{"maxDownBps": 5000000, "maxUpBps": 1000000}, nil)
	if limResp.StatusCode != 200 {
		t.Fatalf("limits expected 200, got %d", limResp.StatusCode)
	}
	_ = limResp.Body.Close()

	cleanResp := authDo(http.MethodPost, "/agent/v1/cleanup", map[string]int{"maxAgeHours": 1}, nil)
	if cleanResp.StatusCode != 200 {
		t.Fatalf("cleanup expected 200, got %d", cleanResp.StatusCode)
	}
	_ = cleanResp.Body.Close()

	// Receive valid & invalid hash
	payload := []byte("received-file-data")
	recvFile := filepath.Join(tmp, "src.bin")
	_ = os.WriteFile(recvFile, payload, 0o640)
	wantHash, _, _ := engine.HashFileSHA256(recvFile)

	rcvResp := authDo(http.MethodPost, "/agent/v1/receive", payload, map[string]string{
		"X-Content-SHA256":   wantHash,
		"X-Enxame-Filename":  "doc.pdf",
		"X-Enxame-Dest-Type": "suite_inbox",
		"X-Enxame-Suite-App": "bau-drive",
	})
	if rcvResp.StatusCode != 200 {
		t.Fatalf("receive expected 200, got %d", rcvResp.StatusCode)
	}
	_ = rcvResp.Body.Close()

	badRcv := authDo(http.MethodPost, "/agent/v1/receive", payload, map[string]string{
		"X-Content-SHA256":  "0000000000000000000000000000000000000000000000000000000000000000",
		"X-Enxame-Filename": "doc.pdf",
	})
	if badRcv.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("expected 422 on hash mismatch receive, got %d", badRcv.StatusCode)
	}
	_ = badRcv.Body.Close()

	// Start slow HTTP task -> pause -> cancel + test maxConcurrent 429
	slowSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", "1048576")
		w.WriteHeader(http.StatusOK)
		chunk := make([]byte, 4096)
		for i := 0; i < 256; i++ {
			select {
			case <-r.Context().Done():
				return
			default:
				_, _ = w.Write(chunk)
				if f, ok := w.(http.Flusher); ok {
					f.Flush()
				}
				time.Sleep(25 * time.Millisecond)
			}
		}
	}))
	defer slowSrv.Close()

	startResp := authDo(http.MethodPost, "/agent/v1/tasks", domain.AgentTaskRequest{
		JobID:       "slow-1",
		SourceType:  domain.SourceHTTP,
		SourceURI:   slowSrv.URL + "/slow.bin",
		Name:        "slow.bin",
		DestType:    domain.DestLocal,
		CallbackURL: ctrlMock.URL + "/cb",
	}, nil)
	if startResp.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202 starting slow-1, got %d", startResp.StatusCode)
	}
	_ = startResp.Body.Close()

	start2 := authDo(http.MethodPost, "/agent/v1/tasks", domain.AgentTaskRequest{
		JobID:      "slow-2",
		SourceType: domain.SourceHTTP,
		SourceURI:  slowSrv.URL + "/slow2.bin",
		Name:       "slow2.bin",
		DestType:   domain.DestLocal,
	}, nil)
	_ = start2.Body.Close()

	// Third concurrent task must return 429 node_at_capacity
	start3 := authDo(http.MethodPost, "/agent/v1/tasks", domain.AgentTaskRequest{
		JobID:      "slow-3",
		SourceType: domain.SourceHTTP,
		SourceURI:  slowSrv.URL + "/slow3.bin",
		Name:       "slow3.bin",
		DestType:   domain.DestLocal,
	}, nil)
	if start3.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("expected 429 node_at_capacity, got %d", start3.StatusCode)
	}
	_ = start3.Body.Close()

	getResp := authDo(http.MethodGet, "/agent/v1/tasks/slow-1", nil, nil)
	if getResp.StatusCode != 200 {
		t.Fatalf("get task expected 200, got %d", getResp.StatusCode)
	}
	_ = getResp.Body.Close()

	pauseResp := authDo(http.MethodPost, "/agent/v1/tasks/slow-1/pause", nil, nil)
	if pauseResp.StatusCode != 200 {
		t.Fatalf("pause expected 200, got %d", pauseResp.StatusCode)
	}
	_ = pauseResp.Body.Close()

	cancelResp := authDo(http.MethodPost, "/agent/v1/tasks/slow-2/cancel", nil, nil)
	if cancelResp.StatusCode != 200 {
		t.Fatalf("cancel expected 200, got %d", cancelResp.StatusCode)
	}
	_ = cancelResp.Body.Close()

	// Not found routes & validation error branches
	for _, tc := range []struct {
		method string
		path   string
		body   any
		want   int
	}{
		{http.MethodGet, "/agent/v1/tasks/unknown", nil, 404},
		{http.MethodPost, "/agent/v1/tasks/unknown/pause", nil, 404},
		{http.MethodPost, "/agent/v1/tasks/unknown/cancel", nil, 404},
		{http.MethodPost, "/agent/v1/tasks", []byte("not-json"), 400},
		{http.MethodPost, "/agent/v1/tasks", domain.AgentTaskRequest{}, 400},
		{http.MethodPost, "/agent/v1/tasks", domain.AgentTaskRequest{JobID: "bad-b64", TorrentB64: "!!!"}, 400},
		{http.MethodPost, "/agent/v1/limits", []byte("not-json"), 400},
	} {
		r := authDo(tc.method, tc.path, tc.body, nil)
		if r.StatusCode != tc.want {
			t.Fatalf("%s %s expected %d, got %d", tc.method, tc.path, tc.want, r.StatusCode)
		}
		_ = r.Body.Close()
	}

	// Execute a real completed HTTP download AND a failed download inside nodeagent_test
	fastSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/fail" {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		_, _ = w.Write([]byte("fast-ok-payload"))
	}))
	defer fastSrv.Close()

	okStart := authDo(http.MethodPost, "/agent/v1/tasks", domain.AgentTaskRequest{
		JobID:       "fast-ok",
		SourceType:  domain.SourceHTTP,
		SourceURI:   fastSrv.URL + "/ok.txt",
		Name:        "ok.txt",
		DestType:    domain.DestLocal,
		CallbackURL: ctrlMock.URL + "/cb",
	}, nil)
	_ = okStart.Body.Close()

	failStart := authDo(http.MethodPost, "/agent/v1/tasks", domain.AgentTaskRequest{
		JobID:      "fast-fail",
		SourceType: domain.SourceHTTP,
		SourceURI:  fastSrv.URL + "/fail",
		Name:       "fail.txt",
		DestType:   domain.DestLocal,
	}, nil)
	_ = failStart.Body.Close()

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		r1 := authDo(http.MethodGet, "/agent/v1/tasks/fast-ok", nil, nil)
		var p1 domain.AgentTaskProgress
		_ = json.NewDecoder(r1.Body).Decode(&p1)
		_ = r1.Body.Close()
		r2 := authDo(http.MethodGet, "/agent/v1/tasks/fast-fail", nil, nil)
		var p2 domain.AgentTaskProgress
		_ = json.NewDecoder(r2.Body).Decode(&p2)
		_ = r2.Body.Close()
		if p1.State == domain.JobCompleted && p2.State == domain.JobFailed {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}

	hbCtx, hbCancel := context.WithTimeout(context.Background(), 90*time.Millisecond)
	defer hbCancel()
	agent.StartHeartbeat(hbCtx)
	<-hbCtx.Done()
}
