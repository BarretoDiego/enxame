package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/selfstream-hub/enxame/internal/brand"
	"github.com/selfstream-hub/enxame/internal/engine"
	"github.com/selfstream-hub/enxame/internal/loopback"
	"github.com/selfstream-hub/enxame/internal/nodeagent"
)

func main() {
	defaultListen := fmt.Sprintf("127.0.0.1:%d", brand.Current.NodeLocalPort)
	listenAddr := flag.String("listen", envOr("ENXAME_NODE_LISTEN_ADDR", defaultListen), "HTTP listen address (127.0.0.1 only)")
	nodeID := flag.String("node-id", os.Getenv("ENXAME_NODE_ID"), "Node ID assigned by controller (for heartbeats)")
	name := flag.String("name", os.Getenv("ENXAME_NODE_NAME"), "Human-readable node name")
	dataDir := flag.String("data-dir", envOr("ENXAME_NODE_DATA_DIR", "./node-data"), "Node agent state dir (controller.json 0600)")
	downloadDir := flag.String("download-dir", envOr("ENXAME_NODE_DOWNLOAD_DIR", "./downloads"), "Local destination directory")
	tempDir := flag.String("temp-dir", envOr("ENXAME_NODE_TEMP_DIR", "./tmp"), "Temporary download working directory")
	suiteDataRoot := flag.String("suite-data-root", os.Getenv("ENXAME_SUITE_DATA_ROOT"), "SUITE_DATA_ROOT for suite_inbox deliveries")
	engineKind := flag.String("engine", envOr("ENXAME_NODE_ENGINE", "native"), "Download engine: native | aria2")
	aria2RPC := flag.String("aria2-rpc", envOr("ENXAME_NODE_ARIA2_RPC", "http://127.0.0.1:6800/jsonrpc"), "aria2 JSON-RPC URL when --engine=aria2")
	aria2Secret := flag.String("aria2-secret", os.Getenv("ENXAME_NODE_ARIA2_SECRET"), "aria2 RPC secret")
	maxConc := flag.Int("max-concurrent", envIntOr("ENXAME_NODE_MAX_CONCURRENT", 3), "Maximum concurrent active jobs")
	tagsCSV := flag.String("tags", os.Getenv("ENXAME_NODE_TAGS"), "Comma-separated placement tags (e.g. homelab,storage)")
	ctrlToken := flag.String("controller-token", os.Getenv("ENXAME_CONTROLLER_TOKEN"), "Paired controller Bearer token (persisted only as SHA-256 hash)")
	ctrlURL := flag.String("controller-url", os.Getenv("ENXAME_CONTROLLER_URL"), "Optional controller base URL for push heartbeats")
	hbToken := flag.String("heartbeat-token", os.Getenv("ENXAME_NODE_HEARTBEAT_TOKEN"), "Heartbeat token issued by controller")
	flag.Parse()

	var eng engine.Engine
	switch strings.ToLower(strings.TrimSpace(*engineKind)) {
	case "aria2":
		eng = engine.NewAria2Engine(*aria2RPC, *aria2Secret, nil)
	case "native", "":
		eng = engine.NewNativeEngine()
	default:
		log.Fatalf("enxame-node: unsupported engine %q (expected native or aria2)", *engineKind)
	}

	var tags []string
	for _, t := range strings.Split(*tagsCSV, ",") {
		if trimmed := strings.TrimSpace(t); trimmed != "" {
			tags = append(tags, trimmed)
		}
	}

	agent, err := nodeagent.New(nodeagent.Config{
		NodeID:          *nodeID,
		Name:            *name,
		DataDir:         *dataDir,
		DownloadDir:     *downloadDir,
		TempDir:         *tempDir,
		SuiteDataRoot:   *suiteDataRoot,
		MaxConcurrent:   *maxConc,
		Tags:            tags,
		ControllerToken: *ctrlToken,
		ControllerURL:   *ctrlURL,
		HeartbeatToken:  *hbToken,
		Engine:          eng,
	})
	if err != nil {
		log.Fatalf("enxame-node: init failed: %v", err)
	}
	defer agent.Close()

	if tok, created, err := agent.EnsureControllerToken(); err != nil {
		log.Fatalf("enxame-node: token init failed: %v", err)
	} else if created {
		log.Printf("enxame-node: generated one-time controller Bearer token (stored only as SHA-256 hash in %s/controller.json): %s", *dataDir, tok)
	}

	if err := loopback.Check(*listenAddr); err != nil {
		log.Fatalf("enxame-node: %v", err)
	}
	ln, err := net.Listen("tcp", *listenAddr)
	if err != nil {
		log.Fatalf("enxame-node: listen %s failed: %v", *listenAddr, err)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	agent.StartHeartbeat(ctx)

	srv := &http.Server{
		Handler:           agent.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	go func() {
		log.Printf("%s node agent v%s (engine=%s) listening on http://%s", brand.Current.DisplayName, brand.Current.Version, eng.Name(), ln.Addr().String())
		if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
			log.Fatalf("enxame-node: serve error: %v", err)
		}
	}()

	<-ctx.Done()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = srv.Shutdown(shutdownCtx)
}

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func envIntOr(key string, fallback int) int {
	if v := os.Getenv(key); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			return n
		}
	}
	return fallback
}
