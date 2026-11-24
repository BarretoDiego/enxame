package brand

import (
	_ "embed"
	"encoding/json"
	"fmt"
)

//go:embed brand.json
var rawBrandJSON []byte

// Config centralizes all naming, identifiers, schemes, and default ports
// so renaming the application requires editing only internal/brand/brand.json.
type Config struct {
	Slug                    string `json:"slug"`
	DisplayName             string `json:"displayName"`
	Tagline                 string `json:"tagline"`
	Scheme                  string `json:"scheme"`
	BundleID                string `json:"bundleId"`
	Version                 string `json:"version"`
	License                 string `json:"license"`
	Repository              string `json:"repository"`
	ControllerTailscalePort int    `json:"controllerTailscalePort"`
	ControllerLocalPort     int    `json:"controllerLocalPort"`
	NodeTailscalePort       int    `json:"nodeTailscalePort"`
	NodeLocalPort           int    `json:"nodeLocalPort"`
}

// Current holds the active application branding loaded from brand.json.
var Current = mustLoad()

func mustLoad() Config {
	var cfg Config
	if err := json.Unmarshal(rawBrandJSON, &cfg); err != nil {
		panic(fmt.Sprintf("brand: failed to parse embedded brand.json: %v", err))
	}
	if cfg.Slug == "" || cfg.DisplayName == "" || cfg.Scheme == "" {
		panic("brand: brand.json must define slug, displayName, and scheme")
	}
	return cfg
}

// PairingScheme returns the canonical Pairing v2 URI scheme ("<scheme>://pair").
func (c Config) PairingScheme() string {
	return c.Scheme + "://pair"
}

// DeepLinkPrefix returns the deep link prefix ("<scheme>://").
func (c Config) DeepLinkPrefix() string {
	return c.Scheme + "://"
}
