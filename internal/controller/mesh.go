package controller

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/selfstream-hub/enxame/internal/brand"
	"github.com/selfstream-hub/kit-go/discovery"
)

// MeshInfo summarizes the dynamic Tailscale/Headscale mesh network detected at runtime.
// Never hardcodes tailnet DNS suffixes or personal hostnames.
type MeshInfo struct {
	Mode           discovery.MeshNetworkMode `json:"mode"`
	MagicDNSSuffix string                    `json:"magicDnsSuffix,omitempty"`
	SelfDNSName    string                    `json:"selfDnsName,omitempty"`
	PublicURLs     []string                  `json:"publicUrls"`
	Peers          []discovery.TailnetPeer   `json:"peers"`
}

// DetectMeshInfo reads `tailscale status --json` dynamically via kit-go/discovery.
func DetectMeshInfo(ctx context.Context, cli *discovery.Client, explicitPublicURL string, tailscalePort int) MeshInfo {
	if tailscalePort <= 0 {
		tailscalePort = brand.Current.ControllerTailscalePort
	}
	info := MeshInfo{
		Mode:       discovery.MeshModeUnknown,
		PublicURLs: []string{},
		Peers:      []discovery.TailnetPeer{},
	}

	if explicit := strings.TrimRight(strings.TrimSpace(explicitPublicURL), "/"); explicit != "" {
		info.PublicURLs = append(info.PublicURLs, explicit)
	}

	if cli == nil {
		cli = discovery.NewClient(discovery.ClientOptions{Timeout: 2 * time.Second})
	}
	netInfo, err := cli.GetNetworkInfo(ctx)
	if err != nil {
		return info
	}
	info.Mode = netInfo.Mode
	info.MagicDNSSuffix = netInfo.MagicDNSSuffix
	info.Peers = netInfo.Peers
	if len(netInfo.Peers) > 0 {
		info.SelfDNSName = netInfo.Peers[0].DNSName
		meshURL := fmt.Sprintf("https://%s:%d", info.SelfDNSName, tailscalePort)
		if !containsString(info.PublicURLs, meshURL) {
			info.PublicURLs = append(info.PublicURLs, meshURL)
		}
	}
	return info
}

func containsString(list []string, target string) bool {
	for _, s := range list {
		if s == target {
			return true
		}
	}
	return false
}
