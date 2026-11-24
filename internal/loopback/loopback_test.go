package loopback_test

import (
	"testing"

	"github.com/selfstream-hub/enxame/internal/loopback"
)

func TestCheck(t *testing.T) {
	for _, ok := range []string{"127.0.0.1:4640", "127.0.0.1:0", "[::1]:4641", "127.1.2.3:80"} {
		if err := loopback.Check(ok); err != nil {
			t.Errorf("%q must be accepted: %v", ok, err)
		}
	}
	for _, bad := range []string{"0.0.0.0:4640", ":4640", "[::]:4640", "192.168.1.5:4640", "100.64.0.1:4640", "localhost:4640", "example.com:80", "127.0.0.1", ""} {
		if err := loopback.Check(bad); err == nil {
			t.Errorf("%q must be rejected", bad)
		}
	}
}
