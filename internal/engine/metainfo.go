package engine

import (
	"crypto/sha1"
	"encoding/base32"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

// TorrentFile describes a single file entry inside a torrent's info dictionary.
type TorrentFile struct {
	Path   []string
	Length int64
	Offset int64
}

// TorrentMeta represents parsed BEP 3 / BEP 19 metainfo from a .torrent file.
type TorrentMeta struct {
	InfoHash    [20]byte
	InfoHashHex string
	Name        string
	PieceLength int64
	Pieces      [][20]byte
	TotalLength int64
	Files       []TorrentFile
	Trackers    []string
	WebSeeds    []string // BEP 19 url-list
	IsMultiFile bool
}

// MagnetLink represents a parsed BEP 9 magnet URI.
type MagnetLink struct {
	InfoHash    [20]byte
	InfoHashHex string
	DisplayName string
	Trackers    []string
	WebSeeds    []string
}

// ParseTorrent parses a bencoded .torrent file.
func ParseTorrent(raw []byte) (*TorrentMeta, error) {
	decoded, err := BencodeDecode(raw)
	if err != nil {
		return nil, fmt.Errorf("parse torrent: %w", err)
	}
	root, ok := decoded.(map[string]any)
	if !ok {
		return nil, errors.New("parse torrent: root must be a bencode dictionary")
	}

	rawInfo, err := BencodeExtractDictKeyRaw(raw, "info")
	if err != nil {
		return nil, fmt.Errorf("parse torrent info: %w", err)
	}
	infoHash := sha1.Sum(rawInfo)

	infoDict, ok := root["info"].(map[string]any)
	if !ok {
		return nil, errors.New("parse torrent: info must be a dictionary")
	}
	name, _ := infoDict["name"].(string)
	if name == "" {
		return nil, errors.New("parse torrent: missing info.name")
	}
	pieceLen, ok := infoDict["piece length"].(int64)
	if !ok || pieceLen <= 0 {
		return nil, errors.New("parse torrent: invalid piece length")
	}
	piecesRaw, ok := infoDict["pieces"].(string)
	if !ok || len(piecesRaw) == 0 || len(piecesRaw)%20 != 0 {
		return nil, errors.New("parse torrent: invalid pieces hash array")
	}

	numPieces := len(piecesRaw) / 20
	pieces := make([][20]byte, numPieces)
	for i := 0; i < numPieces; i++ {
		copy(pieces[i][:], piecesRaw[i*20:(i+1)*20])
	}

	meta := &TorrentMeta{
		InfoHash:    infoHash,
		InfoHashHex: hex.EncodeToString(infoHash[:]),
		Name:        SanitizeFilename(name),
		PieceLength: pieceLen,
		Pieces:      pieces,
	}

	if length, ok := infoDict["length"].(int64); ok && length >= 0 {
		meta.TotalLength = length
		meta.Files = []TorrentFile{{Path: []string{meta.Name}, Length: length, Offset: 0}}
	} else if rawFiles, ok := infoDict["files"].([]any); ok && len(rawFiles) > 0 {
		meta.IsMultiFile = true
		var offset int64
		for _, item := range rawFiles {
			fd, ok := item.(map[string]any)
			if !ok {
				return nil, errors.New("parse torrent: malformed files entry")
			}
			fLen, ok := fd["length"].(int64)
			if !ok || fLen < 0 {
				return nil, errors.New("parse torrent: invalid file length")
			}
			rawPath, ok := fd["path"].([]any)
			if !ok || len(rawPath) == 0 {
				return nil, errors.New("parse torrent: invalid file path")
			}
			parts := make([]string, 0, len(rawPath))
			for _, p := range rawPath {
				ps, ok := p.(string)
				if !ok || ps == "" || ps == ".." || ps == "." {
					return nil, errors.New("parse torrent: unsafe path component")
				}
				parts = append(parts, SanitizeFilename(ps))
			}
			meta.Files = append(meta.Files, TorrentFile{Path: parts, Length: fLen, Offset: offset})
			offset += fLen
		}
		meta.TotalLength = offset
	} else {
		return nil, errors.New("parse torrent: missing info.length or info.files")
	}

	// Trackers: announce + announce-list
	seenTrackers := map[string]struct{}{}
	addTracker := func(t string) {
		t = strings.TrimSpace(t)
		if t == "" {
			return
		}
		if _, dup := seenTrackers[t]; dup {
			return
		}
		seenTrackers[t] = struct{}{}
		meta.Trackers = append(meta.Trackers, t)
	}
	if ann, ok := root["announce"].(string); ok {
		addTracker(ann)
	}
	if annList, ok := root["announce-list"].([]any); ok {
		for _, tier := range annList {
			if tierSlice, ok := tier.([]any); ok {
				for _, t := range tierSlice {
					if ts, ok := t.(string); ok {
						addTracker(ts)
					}
				}
			}
		}
	}

	// BEP 19 WebSeeds: url-list (can be string or list of strings)
	if ul, ok := root["url-list"].(string); ok && strings.TrimSpace(ul) != "" {
		meta.WebSeeds = append(meta.WebSeeds, strings.TrimSpace(ul))
	} else if ulList, ok := root["url-list"].([]any); ok {
		for _, item := range ulList {
			if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
				meta.WebSeeds = append(meta.WebSeeds, strings.TrimSpace(s))
			}
		}
	}

	return meta, nil
}

// ParseMagnet parses a magnet:?xt=urn:btih:... URI.
func ParseMagnet(raw string) (*MagnetLink, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || strings.ToLower(u.Scheme) != "magnet" {
		return nil, errors.New("invalid magnet URI scheme")
	}
	q := u.Query()
	var hashBytes []byte
	for _, xt := range q["xt"] {
		lower := strings.ToLower(strings.TrimSpace(xt))
		if strings.HasPrefix(lower, "urn:btih:") {
			rawHash := strings.TrimPrefix(xt, xt[:len("urn:btih:")])
			rawHash = strings.TrimSpace(rawHash)
			if len(rawHash) == 40 {
				b, err := hex.DecodeString(rawHash)
				if err != nil {
					return nil, fmt.Errorf("invalid hex btih infohash: %w", err)
				}
				hashBytes = b
				break
			}
			if len(rawHash) == 32 {
				b, err := base32.StdEncoding.DecodeString(strings.ToUpper(rawHash))
				if err != nil {
					return nil, fmt.Errorf("invalid base32 btih infohash: %w", err)
				}
				hashBytes = b
				break
			}
		}
	}
	if len(hashBytes) != 20 {
		return nil, errors.New("magnet URI missing valid xt=urn:btih:<hash>")
	}

	var ih [20]byte
	copy(ih[:], hashBytes)
	dn := strings.TrimSpace(q.Get("dn"))
	if dn == "" {
		dn = hex.EncodeToString(ih[:])
	}

	return &MagnetLink{
		InfoHash:    ih,
		InfoHashHex: hex.EncodeToString(ih[:]),
		DisplayName: SanitizeFilename(dn),
		Trackers:    q["tr"],
		WebSeeds:    q["ws"],
	}, nil
}

// PieceLengthFor returns the exact byte length of piece idx.
func (m *TorrentMeta) PieceLengthFor(idx int) int64 {
	if idx < 0 || idx >= len(m.Pieces) {
		return 0
	}
	if idx == len(m.Pieces)-1 {
		rem := m.TotalLength % m.PieceLength
		if rem != 0 {
			return rem
		}
	}
	return m.PieceLength
}

// BuildSingleFileTorrent creates a valid BEP 3 .torrent byte slice for a local file.
func BuildSingleFileTorrent(filePath string, pieceLength int64, trackers []string, webSeeds []string) ([]byte, *TorrentMeta, error) {
	data, err := os.ReadFile(filePath)
	if err != nil {
		return nil, nil, err
	}
	if pieceLength <= 0 {
		pieceLength = 16 * 1024
	}

	var piecesBuf []byte
	for offset := 0; offset < len(data); offset += int(pieceLength) {
		end := offset + int(pieceLength)
		if end > len(data) {
			end = len(data)
		}
		sum := sha1.Sum(data[offset:end])
		piecesBuf = append(piecesBuf, sum[:]...)
	}

	info := map[string]any{
		"name":         filepath.Base(filePath),
		"length":       int64(len(data)),
		"piece length": pieceLength,
		"pieces":       string(piecesBuf),
	}
	root := map[string]any{
		"info":       info,
		"created by": "Enxame/0.1",
	}
	if len(trackers) > 0 {
		root["announce"] = trackers[0]
		if len(trackers) > 1 {
			tiers := make([]any, 0, len(trackers))
			for _, t := range trackers {
				tiers = append(tiers, []any{t})
			}
			root["announce-list"] = tiers
		}
	}
	if len(webSeeds) == 1 {
		root["url-list"] = webSeeds[0]
	} else if len(webSeeds) > 1 {
		root["url-list"] = webSeeds
	}

	raw, err := BencodeEncode(root)
	if err != nil {
		return nil, nil, err
	}
	meta, err := ParseTorrent(raw)
	if err != nil {
		return nil, nil, err
	}
	return raw, meta, nil
}
