package domain_test

import (
	"encoding/base64"
	"testing"

	"github.com/selfstream-hub/enxame/internal/domain"
)

func TestAutoFillInference(t *testing.T) {
	cases := []struct {
		name       string
		uri        string
		torrentB64 string
		wantType   domain.SourceType
		wantName   string
		wantCat    string
	}{
		{
			name:     "magnet movie",
			uri:      "magnet:?xt=urn:btih:dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c&dn=Big+Buck+Bunny+1080p+BluRay",
			wantType: domain.SourceMagnet,
			wantName: "Big Buck Bunny 1080p BluRay",
			wantCat:  "filmes",
		},
		{
			name:     "magnet series",
			uri:      "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=Severance.S02E01.1080p.WEB-DL",
			wantType: domain.SourceMagnet,
			wantName: "Severance.S02E01.1080p.WEB-DL",
			wantCat:  "series",
		},
		{
			name:     "magnet music flac",
			uri:      "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=Pink+Floyd+Animals+1977+FLAC",
			wantType: domain.SourceMagnet,
			wantName: "Pink Floyd Animals 1977 FLAC",
			wantCat:  "musica",
		},
		{
			name:     "http epub",
			uri:      "https://example.org/books/Duna%20Frank%20Herbert.epub",
			wantType: domain.SourceHTTP,
			wantName: "Duna Frank Herbert.epub",
			wantCat:  "livros",
		},
		{
			name:     "http linux iso",
			uri:      "https://cdimage.debian.org/debian-cd/debian-12.7.0-amd64-netinst.iso",
			wantType: domain.SourceHTTP,
			wantName: "debian-12.7.0-amd64-netinst.iso",
			wantCat:  "arquivos",
		},
		{
			name:     "youtube video",
			uri:      "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
			wantType: domain.SourceYTDLP,
			wantName: "www.youtube.com-dQw4w9WgXcQ",
			wantCat:  "filmes",
		},
		{
			name:     "bandcamp music",
			uri:      "https://artist.bandcamp.com/album/demo-ep",
			wantType: domain.SourceYTDLP,
			wantName: "demo-ep",
			wantCat:  "musica",
		},
		{
			name:       "torrent b64 extracts info.name",
			torrentB64: base64.StdEncoding.EncodeToString([]byte("d4:infod4:name18:Ubuntu.24.04.2.isoee")),
			wantType:   domain.SourceTorrent,
			wantName:   "Ubuntu.24.04.2.iso",
			wantCat:    "arquivos",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			gotType := domain.InferSourceType(tc.uri, tc.torrentB64)
			if gotType != tc.wantType {
				t.Fatalf("sourceType: got %q want %q", gotType, tc.wantType)
			}
			gotName := domain.InferJobName(tc.uri, tc.torrentB64, gotType)
			if gotName != tc.wantName {
				t.Fatalf("name: got %q want %q", gotName, tc.wantName)
			}
			gotCat := domain.InferCategory(gotName, tc.uri, gotType)
			if gotCat != tc.wantCat {
				t.Fatalf("category: got %q want %q", gotCat, tc.wantCat)
			}
		})
	}
}

func TestCategoryAliasMatchingInRules(t *testing.T) {
	rules := []domain.Rule{
		{
			ID:            "r1",
			Name:          "Filmes -> Matinê",
			Priority:      10,
			Enabled:       true,
			MatchCategory: "filmes",
			DestType:      domain.DestSuiteInbox,
			SuiteApp:      "matine",
		},
	}
	res := domain.EvaluateRules(domain.RuleMatchInput{Name: "Test", Category: "filme"}, rules)
	if !res.Matched || res.SuiteApp != "matine" {
		t.Fatalf("expected singular 'filme' to match plural rule 'filmes', got %+v", res)
	}
}
