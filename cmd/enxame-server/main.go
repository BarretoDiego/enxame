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
	"path/filepath"
	"strconv"
	"syscall"
	"time"

	"github.com/selfstream-hub/enxame/internal/brand"
	"github.com/selfstream-hub/enxame/internal/controller"
	"github.com/selfstream-hub/enxame/internal/loopback"
	"github.com/selfstream-hub/enxame/internal/store"
	"github.com/selfstream-hub/kit-go/pairing"
)

func main() {
	defaultListen := fmt.Sprintf("127.0.0.1:%d", brand.Current.ControllerLocalPort)
	listenAddr := flag.String("listen", envOr("ENXAME_LISTEN_ADDR", defaultListen), "HTTP listen address (127.0.0.1 only)")
	dataDir := flag.String("data-dir", envOr("ENXAME_DATA_DIR", "./data"), "Controller data directory (SQLite + devices.json)")
	serverName := flag.String("name", envOr("ENXAME_SERVER_NAME", brand.Current.DisplayName), "Human-readable server name for Pairing QR")
	publicURL := flag.String("public-url", os.Getenv("ENXAME_PUBLIC_URL"), "Optional explicit HTTPS public/mesh URL for QR & callbacks")
	tsPort := flag.Int("tailscale-port", envIntOr("ENXAME_TAILSCALE_PORT", brand.Current.ControllerTailscalePort), "Tailscale Serve / Caddy HTTPS port")
	suiteDataRoot := flag.String("suite-data-root", os.Getenv("ENXAME_SUITE_DATA_ROOT"), "Optional SUITE_DATA_ROOT path")
	demoFlag := flag.Bool("demo", controller.IsDemoMode(), "Enable DEMO_MODE with seeded sample nodes and rules")
	flag.Parse()

	if err := os.MkdirAll(*dataDir, 0o700); err != nil {
		log.Fatalf("enxame-server: failed to create data dir %s: %v", *dataDir, err)
	}

	st, err := store.Open(filepath.Join(*dataDir, brand.Current.Slug+".sqlite"))
	if err != nil {
		log.Fatalf("enxame-server: sqlite error: %v", err)
	}
	defer st.Close()

	pairSrv, err := pairing.NewServer(pairing.ServerOptions{
		DevicesFile: filepath.Join(*dataDir, "devices.json"),
	})
	if err != nil {
		log.Fatalf("enxame-server: pairing init error: %v", err)
	}

	callbackBase := *publicURL
	if callbackBase == "" {
		callbackBase = "http://" + *listenAddr
	}

	ctrl, err := controller.New(controller.Config{
		ServerName:      *serverName,
		DataDir:         *dataDir,
		PublicURL:       *publicURL,
		CallbackBaseURL: callbackBase,
		TailscalePort:   *tsPort,
		SuiteDataRoot:   *suiteDataRoot,
		DemoMode:        *demoFlag,
	}, st, pairSrv)
	if err != nil {
		log.Fatalf("enxame-server: controller init error: %v", err)
	}
	defer ctrl.Close()

	handler, err := ctrl.Handler()
	if err != nil {
		log.Fatalf("enxame-server: handler init error: %v", err)
	}

	if err := loopback.Check(*listenAddr); err != nil {
		log.Fatalf("enxame-server: %v", err)
	}
	ln, err := net.Listen("tcp", *listenAddr)
	if err != nil {
		log.Fatalf("enxame-server: listen %s failed: %v", *listenAddr, err)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	ctrl.StartBackground(ctx)

	srv := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
	}

	go func() {
		log.Printf("%s controller v%s listening on http://%s (demo=%v)", brand.Current.DisplayName, brand.Current.Version, ln.Addr().String(), *demoFlag)
		if err := srv.Serve(ln); err != nil && err != http.ErrServerClosed {
			log.Fatalf("enxame-server: serve error: %v", err)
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
