package engine

import (
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

// PeerAddr represents a BitTorrent peer TCP endpoint returned by a tracker.
type PeerAddr struct {
	IP   net.IP
	Port uint16
}

// String returns host:port.
func (p PeerAddr) String() string {
	return net.JoinHostPort(p.IP.String(), strconv.Itoa(int(p.Port)))
}

// AnnounceParams holds parameters for a BEP 3 HTTP tracker announce request.
type AnnounceParams struct {
	InfoHash   [20]byte
	PeerID     [20]byte
	Port       int
	Uploaded   int64
	Downloaded int64
	Left       int64
	Event      string // "started", "completed", "stopped", ""
}

// AnnounceHTTP announces to an HTTP(S) BEP 3 tracker and parses compact or dictionary peer lists.
func AnnounceHTTP(ctx context.Context, client *http.Client, trackerURL string, params AnnounceParams) ([]PeerAddr, int, error) {
	if client == nil {
		client = &http.Client{Timeout: 8 * time.Second}
	}
	u, err := url.Parse(trackerURL)
	if err != nil {
		return nil, 0, err
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return nil, 0, fmt.Errorf("unsupported tracker scheme %q", u.Scheme)
	}

	q := u.Query()
	q.Set("info_hash", string(params.InfoHash[:]))
	q.Set("peer_id", string(params.PeerID[:]))
	q.Set("port", strconv.Itoa(params.Port))
	q.Set("uploaded", strconv.FormatInt(params.Uploaded, 10))
	q.Set("downloaded", strconv.FormatInt(params.Downloaded, 10))
	q.Set("left", strconv.FormatInt(params.Left, 10))
	q.Set("compact", "1")
	if params.Event != "" {
		q.Set("event", params.Event)
	}
	u.RawQuery = q.Encode()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, 0, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, 0, fmt.Errorf("tracker HTTP %d", resp.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 512*1024))
	if err != nil {
		return nil, 0, err
	}
	decoded, err := BencodeDecode(body)
	if err != nil {
		return nil, 0, fmt.Errorf("tracker decode: %w", err)
	}
	dict, ok := decoded.(map[string]any)
	if !ok {
		return nil, 0, fmt.Errorf("tracker response is not a dict")
	}
	if reason, ok := dict["failure reason"].(string); ok && reason != "" {
		return nil, 0, fmt.Errorf("tracker error: %s", reason)
	}
	interval := 30
	if iv, ok := dict["interval"].(int64); ok && iv > 0 {
		interval = int(iv)
	}

	var peers []PeerAddr
	switch p := dict["peers"].(type) {
	case string:
		raw := []byte(p)
		for i := 0; i+6 <= len(raw); i += 6 {
			ip := net.IPv4(raw[i], raw[i+1], raw[i+2], raw[i+3])
			port := binary.BigEndian.Uint16(raw[i+4 : i+6])
			if port > 0 {
				peers = append(peers, PeerAddr{IP: ip, Port: port})
			}
		}
	case []any:
		for _, item := range p {
			pd, ok := item.(map[string]any)
			if !ok {
				continue
			}
			ipStr, _ := pd["ip"].(string)
			portVal, _ := pd["port"].(int64)
			if ip := net.ParseIP(ipStr); ip != nil && portVal > 0 && portVal <= 65535 {
				peers = append(peers, PeerAddr{IP: ip, Port: uint16(portVal)})
			}
		}
	}
	return peers, interval, nil
}

// LocalTracker is a lightweight in-memory BEP 3 HTTP tracker for local/LAN/mesh swarm tests.
type LocalTracker struct {
	mu    sync.Mutex
	peers map[string]map[string]PeerAddr // infoHash -> addr -> PeerAddr
}

// NewLocalTracker creates an in-memory HTTP tracker handler.
func NewLocalTracker() *LocalTracker {
	return &LocalTracker{
		peers: make(map[string]map[string]PeerAddr),
	}
}

// ServeHTTP handles BEP 3 /announce requests.
func (t *LocalTracker) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	ih := q.Get("info_hash")
	if len(ih) != 20 {
		resp, _ := BencodeEncode(map[string]any{"failure reason": "invalid info_hash"})
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(resp)
		return
	}
	port, _ := strconv.Atoi(q.Get("port"))
	ipStr := q.Get("ip")
	if ipStr == "" {
		host, _, err := net.SplitHostPort(r.RemoteAddr)
		if err == nil {
			ipStr = host
		} else {
			ipStr = "127.0.0.1"
		}
	}
	ip := net.ParseIP(strings.Trim(ipStr, "[]"))
	if ip == nil || ip.IsUnspecified() || ip.To4() == nil {
		ip = net.IPv4(127, 0, 0, 1)
	}
	ip4 := ip.To4()

	t.mu.Lock()
	swarm, ok := t.peers[ih]
	if !ok {
		swarm = make(map[string]PeerAddr)
		t.peers[ih] = swarm
	}
	event := q.Get("event")
	selfKey := fmt.Sprintf("%s:%d", ip4.String(), port)
	if event == "stopped" {
		delete(swarm, selfKey)
	} else if port > 0 && port <= 65535 {
		swarm[selfKey] = PeerAddr{IP: ip4, Port: uint16(port)}
	}

	var compact []byte
	for k, p := range swarm {
		if k == selfKey {
			continue
		}
		p4 := p.IP.To4()
		if p4 == nil {
			continue
		}
		var entry [6]byte
		copy(entry[0:4], p4)
		binary.BigEndian.PutUint16(entry[4:6], p.Port)
		compact = append(compact, entry[:]...)
	}
	t.mu.Unlock()

	resp, _ := BencodeEncode(map[string]any{
		"interval": int64(15),
		"peers":    string(compact),
	})
	w.Header().Set("Content-Type", "text/plain")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(resp)
}
