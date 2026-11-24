package brand_test

import (
	"testing"

	"github.com/selfstream-hub/enxame/internal/brand"
)

func TestBrandConfig(t *testing.T) {
	if brand.Current.Slug != "enxame" {
		t.Fatalf("expected slug enxame, got %s", brand.Current.Slug)
	}
	if brand.Current.PairingScheme() != "enxame://pair" {
		t.Fatalf("unexpected pairing scheme: %s", brand.Current.PairingScheme())
	}
	if brand.Current.DeepLinkPrefix() != "enxame://" {
		t.Fatalf("unexpected deep link prefix: %s", brand.Current.DeepLinkPrefix())
	}
	if brand.Current.BundleID != "org.selfstream.enxame" {
		t.Fatalf("unexpected bundle id: %s", brand.Current.BundleID)
	}
}
