package domain

import (
	"encoding/base64"
	"net/url"
	"path"
	"regexp"
	"strings"
)

var (
	reSeriesToken = regexp.MustCompile(`(?i)(?:^|[\s._\-\[\(])(?:s\d{1,2}e\d{1,2}|\d{1,2}x\d{2}|s\d{1,2}\s*complete|season\s*\d+|temporada\s*\d+)(?:$|[\s._\-\]\)])`)
	reVideoToken  = regexp.MustCompile(`(?i)(?:^|[\s._\-\[\(])(?:2160p|1080p|720p|4k|uhd|bluray|blu-ray|bdrip|brrip|web-dl|webdl|webrip|hdrip|remux|x264|x265|h\.?264|h\.?265|hevc|av1|dvdrip|dublado|legendado)(?:$|[\s._\-\]\)])`)
	reAudioToken  = regexp.MustCompile(`(?i)(?:^|[\s._\-\[\(])(?:flac|320kbps|v0|mp3|alac|vinyl|cd-rip|cdrip|web-flac|discography|discografia|soundtrack|ost|24bit|16bit)(?:$|[\s._\-\]\)])`)
	reBookToken   = regexp.MustCompile(`(?i)(?:^|[\s._\-\[\(])(?:epub|mobi|azw3|ebook|e-book|audiobook|manga|mangá|cbz|cbr)(?:$|[\s._\-\]\)])`)

	ytdlpHosts = []string{
		"youtube.com",
		"youtu.be",
		"music.youtube.com",
		"vimeo.com",
		"twitch.tv",
		"tiktok.com",
		"soundcloud.com",
		"dailymotion.com",
		"bandcamp.com",
		"instagram.com",
		"twitter.com",
		"x.com",
	}

	videoExts   = map[string]bool{".mkv": true, ".mp4": true, ".avi": true, ".mov": true, ".webm": true, ".m4v": true, ".ts": true, ".m2ts": true, ".mpg": true, ".mpeg": true}
	audioExts   = map[string]bool{".flac": true, ".mp3": true, ".m4a": true, ".opus": true, ".ogg": true, ".wav": true, ".alac": true, ".ape": true, ".aac": true, ".wma": true}
	bookExts    = map[string]bool{".epub": true, ".mobi": true, ".azw3": true, ".cbz": true, ".cbr": true, ".djvu": true, ".fb2": true, ".pdf": true}
	archiveExts = map[string]bool{".iso": true, ".dmg": true, ".img": true, ".zip": true, ".tar": true, ".gz": true, ".tgz": true, ".xz": true, ".bz2": true, ".7z": true, ".rar": true, ".deb": true, ".rpm": true, ".appimage": true, ".apk": true, ".pkg": true, ".exe": true}

	categoryAliases = map[string]string{
		"filme":     "filmes",
		"filmes":    "filmes",
		"movie":     "filmes",
		"movies":    "filmes",
		"video":     "filmes",
		"vídeo":     "filmes",
		"videos":    "filmes",
		"vídeos":    "filmes",
		"serie":     "series",
		"série":     "series",
		"series":    "series",
		"séries":    "series",
		"tv":        "series",
		"musica":    "musica",
		"música":    "musica",
		"musicas":   "musica",
		"músicas":   "musica",
		"music":     "musica",
		"audio":     "musica",
		"áudio":     "musica",
		"livro":     "livros",
		"livros":    "livros",
		"book":      "livros",
		"books":     "livros",
		"ebook":     "livros",
		"arquivo":   "arquivos",
		"arquivos":  "arquivos",
		"docs":      "arquivos",
		"documento": "arquivos",
	}
)

// NormalizeCategory maps common singular/plural/accent variants to canonical Portuguese slugs.
func NormalizeCategory(raw string) string {
	key := strings.ToLower(strings.TrimSpace(raw))
	if canon, ok := categoryAliases[key]; ok {
		return canon
	}
	return key
}

// CategoryMatches compares a job category against a rule category supporting singular/plural/accent aliases.
func CategoryMatches(jobCat, ruleCat string) bool {
	jc := strings.ToLower(strings.TrimSpace(jobCat))
	rc := strings.ToLower(strings.TrimSpace(ruleCat))
	if jc == "" || rc == "" {
		return false
	}
	if jc == rc {
		return true
	}
	return NormalizeCategory(jc) == NormalizeCategory(rc)
}

// InferSourceType detects the download source type from a URI or base64 torrent payload.
func InferSourceType(rawURI, torrentB64 string) SourceType {
	if strings.TrimSpace(torrentB64) != "" {
		return SourceTorrent
	}
	trimmed := strings.TrimSpace(rawURI)
	lower := strings.ToLower(trimmed)
	switch {
	case strings.HasPrefix(lower, "magnet:"):
		return SourceMagnet
	case strings.HasSuffix(lower, ".torrent"):
		return SourceTorrent
	case strings.HasPrefix(lower, "http://"), strings.HasPrefix(lower, "https://"):
		if u, err := url.Parse(trimmed); err == nil {
			if strings.HasSuffix(strings.ToLower(u.Path), ".torrent") {
				return SourceTorrent
			}
			host := strings.ToLower(u.Hostname())
			for _, h := range ytdlpHosts {
				if host == h || strings.HasSuffix(host, "."+h) {
					return SourceYTDLP
				}
			}
		}
		return SourceHTTP
	default:
		return ""
	}
}

// InferJobName extracts a human-friendly display name from a magnet URI, HTTP URL, or .torrent payload.
func InferJobName(rawURI, torrentB64 string, srcType SourceType) string {
	if srcType == SourceTorrent && strings.TrimSpace(torrentB64) != "" {
		if name := extractTorrentNameFromB64(torrentB64); name != "" {
			return name
		}
	}
	trimmed := strings.TrimSpace(rawURI)
	if srcType == SourceMagnet || strings.HasPrefix(strings.ToLower(trimmed), "magnet:") {
		if u, err := url.Parse(trimmed); err == nil {
			if dn := strings.TrimSpace(u.Query().Get("dn")); dn != "" {
				return dn
			}
		}
		return "magnet-download"
	}
	if u, err := url.Parse(trimmed); err == nil {
		if srcType == SourceYTDLP {
			if v := strings.TrimSpace(u.Query().Get("v")); v != "" {
				return u.Hostname() + "-" + v
			}
		}
		base := strings.TrimSpace(path.Base(u.Path))
		if decoded, err := url.PathUnescape(base); err == nil {
			base = strings.TrimSpace(decoded)
		}
		if base != "" && base != "/" && base != "." {
			return strings.TrimSuffix(base, ".torrent")
		}
		if host := u.Hostname(); host != "" {
			return host
		}
	}
	return "download"
}

// InferCategory guesses the best suite category from name, URI, and source type.
func InferCategory(name, rawURI string, srcType SourceType) string {
	ext := detectExtension(name, rawURI)
	sample := strings.TrimSpace(name + " " + rawURI)

	if audioExts[ext] {
		return "musica"
	}
	if bookExts[ext] {
		return "livros"
	}
	if archiveExts[ext] {
		return "arquivos"
	}
	if reSeriesToken.MatchString(sample) {
		return "series"
	}
	if videoExts[ext] || reVideoToken.MatchString(sample) {
		return "filmes"
	}
	if reAudioToken.MatchString(sample) {
		return "musica"
	}
	if reBookToken.MatchString(sample) {
		return "livros"
	}
	if srcType == SourceYTDLP {
		lower := strings.ToLower(rawURI)
		if strings.Contains(lower, "soundcloud.com") || strings.Contains(lower, "bandcamp.com") || strings.Contains(lower, "music.youtube.com") {
			return "musica"
		}
		return "filmes"
	}
	return ""
}

// extractTorrentNameFromB64 performs a lightweight scan of a bencoded .torrent payload
// to find the `4:name<len>:<value>` entry without coupling domain to the engine package.
func extractTorrentNameFromB64(b64 string) string {
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(b64))
	if err != nil || len(raw) == 0 {
		return ""
	}
	const marker = "4:name"
	idx := strings.Index(string(raw), marker)
	if idx < 0 {
		return ""
	}
	rest := raw[idx+len(marker):]
	colon := -1
	for i := 0; i < len(rest) && i < 12; i++ {
		if rest[i] == ':' {
			colon = i
			break
		}
		if rest[i] < '0' || rest[i] > '9' {
			return ""
		}
	}
	if colon <= 0 {
		return ""
	}
	n := 0
	for i := 0; i < colon; i++ {
		n = n*10 + int(rest[i]-'0')
	}
	if n <= 0 || n > 512 || colon+1+n > len(rest) {
		return ""
	}
	return strings.TrimSpace(string(rest[colon+1 : colon+1+n]))
}
