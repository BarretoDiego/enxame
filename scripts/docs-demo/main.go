// Command docs-demo starts the real Enxame controller and web UI on loopback with a
// fictional data set, for documentation screenshots (scripts/capture-docs.mjs).
// It never starts the background loops, so no node is contacted.
//
//	go run ./scripts/docs-demo -data "$(mktemp -d)" -port 0
//
// Prints one JSON line {"url","token"} when ready and serves until SIGINT/SIGTERM.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"github.com/selfstream-hub/kit-go/pairing"

	"github.com/selfstream-hub/enxame/internal/brand"
	"github.com/selfstream-hub/enxame/internal/controller"
	"github.com/selfstream-hub/enxame/internal/domain"
	"github.com/selfstream-hub/enxame/internal/store"
)

const (
	mib = int64(1024 * 1024)
	gib = 1024 * mib
)

func main() {
	dataDir := flag.String("data", "", "empty temporary data directory (required)")
	port := flag.Int("port", 0, "loopback port (0 = any free port)")
	flag.Parse()
	if *dataDir == "" {
		fatal(fmt.Errorf("-data is required"))
	}
	check(os.MkdirAll(*dataDir, 0o700))

	st, err := store.Open(filepath.Join(*dataDir, brand.Current.Slug+".sqlite"))
	check(err)
	defer st.Close()
	ps, err := pairing.NewServer(pairing.ServerOptions{DevicesFile: filepath.Join(*dataDir, "devices.json")})
	check(err)

	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", *port))
	check(err)
	base := "http://" + ln.Addr().String()
	ctrl, err := controller.New(controller.Config{
		ServerName: "DemoHomeLab", DataDir: *dataDir, CallbackBaseURL: base, TailscalePort: 8640,
	}, st, ps)
	check(err)
	defer ctrl.Close()

	seed(st)
	token := pair(ps)

	h, err := ctrl.Handler()
	check(err)
	srv := &http.Server{Handler: h, ReadHeaderTimeout: 10 * time.Second}
	go func() { _ = srv.Serve(ln) }()
	out, _ := json.Marshal(map[string]string{"url": base, "token": token, "port": fmt.Sprint(ln.Addr().(*net.TCPAddr).Port)})
	fmt.Println(string(out))

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	<-ctx.Done()
	shut, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_ = srv.Shutdown(shut)
}

func check(err error) {
	if err != nil {
		fatal(err)
	}
}

func fatal(err error) {
	fmt.Fprintln(os.Stderr, "docs-demo:", err)
	os.Exit(1)
}

func pair(ps *pairing.Server) string {
	sec, err := ps.CreateSecret()
	check(err)
	nonce, _ := pairing.GenerateNonce()
	claim, err := ps.Claim(pairing.ClaimInput{Secret: sec.Secret, Device: "Navegador de demonstração", Platform: "web", Nonce: nonce})
	check(err)
	_, err = ps.Approve(claim.RequestID, pairing.ApproveOptions{Role: pairing.RoleOwner})
	check(err)
	poll, err := ps.Poll(claim.RequestID, sec.Secret)
	check(err)
	return poll.Token
}

func seed(st *store.Store) {
	now := time.Now().UTC()
	caps := []string{"http", "https", "torrent", "magnet", "webseed", "sha256", "ytdlp"}
	nodes := []domain.Node{
		{ID: "node-homelab", Name: "HomeLab", BaseURL: "https://demo-homelab.example-tailnet.ts.net:8641", Status: domain.NodeOnline, Engine: "native", FreeBytes: uint64(1420 * gib), TotalBytes: uint64(3720 * gib),
			ActiveJobs: 3, MaxConcurrent: 6, RxBps: 38 * mib, TxBps: 6 * mib, MaxRxBps: 120 * mib, Tags: []string{"homelab", "storage", "ssd"}, SuiteDataRoot: "/srv/suite-data"},
		{ID: "node-rpi", Name: "Raspberry Pi 5", BaseURL: "https://demo-rpi.example-tailnet.ts.net:8641", Status: domain.NodeOnline, Engine: "native", FreeBytes: uint64(212 * gib), TotalBytes: uint64(476 * gib),
			ActiveJobs: 1, MaxConcurrent: 2, RxBps: 4 * mib, TxBps: 1 * mib, MaxRxBps: 12 * mib, Tags: []string{"arm64", "low-power"}},
		{ID: "node-mac", Name: "Mac mini do estúdio", BaseURL: "https://demo-mac.example-tailnet.ts.net:8641", Status: domain.NodeOnline, Engine: "aria2", FreeBytes: uint64(388 * gib), TotalBytes: uint64(926 * gib),
			ActiveJobs: 1, MaxConcurrent: 4, RxBps: 9 * mib, TxBps: 2 * mib, MaxRxBps: 60 * mib, Tags: []string{"macos", "apple-silicon"}},
		{ID: "node-nas", Name: "NAS do escritório", BaseURL: "https://demo-nas.example-tailnet.ts.net:8641", Status: domain.NodeOffline, Engine: "native", FreeBytes: uint64(5400 * gib), TotalBytes: uint64(14000 * gib),
			ActiveJobs: 0, MaxConcurrent: 3, Tags: []string{"backup", "hdd"}},
	}
	for i, n := range nodes {
		n.Capabilities = caps
		n.TokenHash = pairing.SHA256Hex("demo-" + n.ID)
		n.AgentToken = "demo-agent-" + n.ID
		n.CreatedAt = now.Add(-time.Duration(30+i) * 24 * time.Hour)
		n.LastSeenAt = now.Add(-time.Duration(3+i) * time.Second)
		if n.Status == domain.NodeOffline {
			n.LastSeenAt = now.Add(-52 * time.Hour)
		}
		check(st.UpsertNode(n))
	}

	rules := []domain.Rule{
		{ID: "r-filmes", Name: "Filmes → Inbox do Matinê", Priority: 10, Enabled: true, MatchCategory: "filmes", DestType: domain.DestSuiteInbox, SuiteApp: "matine", PlacementMode: domain.PlacementFreest, MaxSeedRatio: 1.5},
		{ID: "r-musica", Name: "Álbuns FLAC → Inbox do Vitrola", Priority: 20, Enabled: true, MatchCategory: "musica", DestType: domain.DestSuiteInbox, SuiteApp: "vitrola", PlacementMode: domain.PlacementManual, TargetNodeID: "node-homelab", MaxSeedRatio: 2},
		{ID: "r-livros", Name: "Livros EPUB/PDF → Inbox do Lume Books", Priority: 30, Enabled: true, MatchExt: ".epub,.mobi,.pdf", DestType: domain.DestSuiteInbox, SuiteApp: "lume-books"},
		{ID: "r-iso", Name: "Imagens ISO → Baú Drive (nó mais livre)", Priority: 40, Enabled: true, MatchExt: ".iso", DestType: domain.DestSuiteInbox, SuiteApp: "bau-drive", PlacementMode: domain.PlacementFreest, MaxSeedRatio: 1.2},
		{ID: "r-aulas", Name: "Vídeos de aula (yt-dlp) → Inbox do Folio", Priority: 50, Enabled: true, MatchSourceType: domain.SourceYTDLP, DestType: domain.DestSuiteInbox, SuiteApp: "folio"},
		{ID: "r-backup", Name: "Séries grandes → NAS do escritório", Priority: 60, Enabled: false, MatchCategory: "series", DestType: domain.DestNode, DestTarget: "node-nas", DestSubpath: "series"},
	}
	for _, r := range rules {
		r.CreatedAt = now.Add(-20 * 24 * time.Hour)
		check(st.UpsertRule(r))
	}

	type jd struct {
		id, name, cat, node string
		src                 domain.SourceType
		uri                 string
		state               domain.JobState
		pct                 float64
		total               int64
		down, up            int64
		peers               int
		ago                 time.Duration
		app                 string
		prio                int
		ratio, maxRatio     float64
		errMsg, final       string
	}
	mag := func(h, dn string) string { return "magnet:?xt=urn:btih:" + h + "&dn=" + dn }
	jobs := []jd{
		{id: "j01", name: "ubuntu-24.04.1-desktop-amd64.iso", cat: "iso", node: "node-homelab", src: domain.SourceMagnet, uri: mag("a1b2c3d4e5f60718293a4b5c6d7e8f9012345678", "ubuntu-24.04.1-desktop-amd64.iso"),
			state: domain.JobDownloading, pct: 0.64, total: 6200 * mib, down: 38 * mib, up: 2 * mib, peers: 47, ago: 14 * time.Minute, app: "bau-drive", prio: 1, maxRatio: 1.2},
		{id: "j02", name: "Big Buck Bunny (2008) 1080p", cat: "filmes", node: "node-homelab", src: domain.SourceMagnet, uri: mag("b2c3d4e5f60718293a4b5c6d7e8f901234567890", "Big+Buck+Bunny+1080p"),
			state: domain.JobDownloading, pct: 0.23, total: 1450 * mib, down: 21 * mib, up: 1 * mib, peers: 28, ago: 9 * time.Minute, app: "matine", maxRatio: 1.5},
		{id: "j03", name: "Aula aberta — Introdução a Redes de Computadores", cat: "arquivos", node: "node-mac", src: domain.SourceYTDLP, uri: "https://video.example.org/watch?v=intro-redes",
			state: domain.JobDownloading, pct: 0.45, total: 880 * mib, down: 9 * mib, peers: 0, ago: 6 * time.Minute, app: "folio"},
		{id: "j04", name: "fedora-workstation-live-x86_64.iso", cat: "iso", node: "node-rpi", src: domain.SourceHTTP, uri: "https://mirror.example.org/fedora/fedora-workstation-live-x86_64.iso",
			state: domain.JobDownloading, pct: 0.81, total: 2300 * mib, down: 4 * mib, peers: 0, ago: 21 * time.Minute, app: "bau-drive"},
		{id: "j05", name: "Kevin MacLeod — Coletânea livre (FLAC)", cat: "musica", node: "node-homelab", src: domain.SourceTorrent, uri: "file://colecao-livre.torrent",
			state: domain.JobTransferring, pct: 1, total: 1380 * mib, down: 0, up: 0, peers: 0, ago: 40 * time.Minute, app: "vitrola", maxRatio: 2},
		{id: "j06", name: "debian-12.7.0-amd64-netinst.iso", cat: "iso", node: "node-homelab", src: domain.SourceMagnet, uri: mag("c3d4e5f60718293a4b5c6d7e8f90123456789012", "debian-12.7.0-amd64-netinst.iso"),
			state: domain.JobSeeding, pct: 1, total: 658 * mib, down: 0, up: 3 * mib, peers: 9, ago: 3 * time.Hour, app: "bau-drive", ratio: 1.04, maxRatio: 1.2},
		{id: "j07", name: "Sintel (2010) 4K UHD", cat: "filmes", node: "", src: domain.SourceMagnet, uri: mag("d4e5f60718293a4b5c6d7e8f9012345678901234", "Sintel+4K"),
			state: domain.JobQueued, pct: 0, total: 3100 * mib, ago: 2 * time.Minute, app: "matine", maxRatio: 1.5},
		{id: "j08", name: "Dom Casmurro — Machado de Assis (EPUB)", cat: "livros", node: "node-rpi", src: domain.SourceHTTP, uri: "https://livros.example.org/dom-casmurro.epub",
			state: domain.JobCompleted, pct: 1, total: 2 * mib, ago: 2 * time.Hour, app: "lume-books", final: "/srv/suite-data/lume-books/inbox/dom-casmurro.epub"},
		{id: "j09", name: "Open Source Orchestra — Ao vivo (FLAC)", cat: "musica", node: "node-homelab", src: domain.SourceTorrent, uri: "file://orquestra.torrent",
			state: domain.JobCompleted, pct: 1, total: 910 * mib, ago: 5 * time.Hour, app: "vitrola", ratio: 1.43, maxRatio: 2, final: "/srv/suite-data/vitrola/inbox/open-source-orchestra"},
		{id: "j10", name: "ubuntu-mate-24.04-desktop-arm64.iso", cat: "iso", node: "node-rpi", src: domain.SourceHTTP, uri: "https://mirror.example.org/ubuntu-mate/ubuntu-mate-24.04-desktop-arm64.iso",
			state: domain.JobPaused, pct: 0.37, total: 4100 * mib, ago: 26 * time.Hour, app: "bau-drive"},
		{id: "j11", name: "Documentário — Oceanos (1080p)", cat: "filmes", node: "node-homelab", src: domain.SourceHTTP, uri: "https://acervo.example.org/oceanos-1080p.mkv",
			state: domain.JobFailed, pct: 0.12, total: 2700 * mib, ago: 28 * time.Hour, app: "matine", errMsg: "O servidor respondeu HTTP 404: o arquivo não existe mais na origem."},
		{id: "j12", name: "Manual do Kernel Linux (PDF)", cat: "livros", node: "node-mac", src: domain.SourceHTTP, uri: "https://docs.example.org/kernel-manual.pdf",
			state: domain.JobVerifying, pct: 1, total: 38 * mib, ago: 1 * time.Minute, app: "lume-books"},
		{id: "j13", name: "Série Documental — Temporada 1 (720p)", cat: "series", node: "node-mac", src: domain.SourceMagnet, uri: mag("e5f60718293a4b5c6d7e8f901234567890123456", "Serie+Documental+S01"),
			state: domain.JobDownloading, pct: 0.09, total: 5400 * mib, down: 12 * mib, up: 1 * mib, peers: 19, ago: 4 * time.Minute, app: "matine"},
	}
	for _, j := range jobs {
		created := now.Add(-j.ago)
		dl := int64(float64(j.total) * j.pct)
		job := domain.Job{
			ID: j.id, SourceType: j.src, SourceURI: j.uri, Name: j.name, Category: j.cat, Priority: j.prio,
			PlacementMode: domain.PlacementFreest, AssignedNodeID: j.node, DestType: domain.DestSuiteInbox, SuiteApp: j.app,
			State: j.state, Progress: j.pct, TotalBytes: j.total, DownloadedBytes: dl, UploadedBytes: int64(float64(j.total) * j.ratio),
			DownloadBps: j.down, UploadBps: j.up, Peers: j.peers, SeedRatio: j.ratio, MaxSeedRatio: j.maxRatio,
			ErrorMsg: j.errMsg, FinalPath: j.final, CreatedAt: created, UpdatedAt: now.Add(-time.Duration(len(j.id)) * time.Second),
		}
		if j.up > 0 && j.state == domain.JobDownloading {
			job.UploadBps = j.up
		}
		if j.state == domain.JobCompleted || j.state == domain.JobSeeding {
			done := created.Add(j.ago / 2)
			job.CompletedAt = &done
			job.SHA256 = fmt.Sprintf("%x", pairing.SHA256Hex(j.id))[:64]
		}
		check(st.CreateJob(job))
		events(st, job)
	}

	cfg := domain.DefaultSettings()
	cfg.GlobalMaxDownBps = 80 * mib
	cfg.GlobalMaxUpBps = 10 * mib
	cfg.ScheduleEnabled = true
	cfg.ScheduleStart = "08:00"
	cfg.ScheduleEnd = "22:00"
	cfg.ScheduleDownBps = 25 * mib
	cfg.ScheduleUpBps = 3 * mib
	cfg.DefaultSeedRatio = 1.5
	cfg.TempCleanupHours = 48
	cfg.MaxActiveJobs = 6
	check(st.SaveSettings(cfg))
}

func events(st *store.Store, j domain.Job) {
	add := func(s domain.JobState, m string) { check(st.AddJobEvent(j.ID, s, m)) }
	add(domain.JobQueued, "Download criado pelo painel web")
	if j.State == domain.JobQueued {
		return
	}
	add(domain.JobDispatching, "Regra aplicada e nó escolhido: "+j.AssignedNodeID)
	add(domain.JobDownloading, "Nó aceitou a tarefa e iniciou o download")
	switch j.State {
	case domain.JobFailed:
		add(domain.JobFailed, j.ErrorMsg)
	case domain.JobPaused:
		add(domain.JobPaused, "Pausado pelo usuário")
	case domain.JobCompleted, domain.JobSeeding, domain.JobVerifying, domain.JobTransferring:
		add(domain.JobVerifying, "Verificando SHA-256 do conteúdo")
		if j.State != domain.JobVerifying {
			add(domain.JobTransferring, "Entregando na inbox do app de destino")
		}
		if j.State == domain.JobCompleted || j.State == domain.JobSeeding {
			add(domain.JobCompleted, "Entrega concluída e verificada")
		}
	}
}
