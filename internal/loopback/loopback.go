// Package loopback enforces the suite rule that Enxame listeners bind to 127.0.0.1 only;
// remote exposure is delegated to Tailscale Serve / Headscale + Caddy reverse proxies.
package loopback

import (
	"fmt"
	"net"
	"net/netip"
)

// Check returns an error unless addr ("host:port") resolves to a loopback IP literal
// (127.0.0.0/8 or ::1). Hostnames (including "localhost"), wildcard and empty hosts are rejected
// so a typo can never expose the controller or agent on a LAN interface.
func Check(addr string) error {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return fmt.Errorf("invalid listen address %q: %w", addr, err)
	}
	ip, err := netip.ParseAddr(host)
	if err != nil || !ip.IsLoopback() {
		return fmt.Errorf("listen address %q is not a loopback IP: Enxame only binds to 127.0.0.1 (expose it via tailscale serve / Caddy)", addr)
	}
	return nil
}
