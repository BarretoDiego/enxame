package transfer

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/selfstream-hub/enxame/internal/domain"
	"github.com/selfstream-hub/enxame/internal/engine"
)

// ErrHashMismatch indicates post-move or post-transfer SHA-256 verification failed.
var ErrHashMismatch = errors.New("integrity verification failed: SHA-256 mismatch")

// DeliverRequest describes how to deliver a completed downloaded file to its final destination.
type DeliverRequest struct {
	SourcePath      string
	Filename        string
	ExpectedSHA256  string
	DestType        domain.DestinationType
	DestTarget      string
	DestSubpath     string
	SuiteApp        string
	LocalRoot       string
	SuiteDataRoot   string
	TargetNodeURL   string
	TargetNodeToken string
	HTTPClient      *http.Client
	RcloneBin       string
}

// DeliverResult reports the verified destination path and SHA-256 digest.
type DeliverResult struct {
	FinalPath string `json:"finalPath"`
	SHA256    string `json:"sha256"`
	Bytes     int64  `json:"bytes"`
}

// Deliver moves/transfers SourcePath to the configured destination and verifies SHA-256 integrity.
func Deliver(ctx context.Context, req DeliverRequest) (DeliverResult, error) {
	srcInfo, err := os.Lstat(req.SourcePath)
	if err != nil {
		return DeliverResult{}, err
	}
	isDir := srcInfo.IsDir()
	srcHash := strings.ToLower(strings.TrimSpace(req.ExpectedSHA256))
	var srcSize int64
	if srcHash == "" || isDir {
		computed, size, err := engine.HashPathSHA256(req.SourcePath)
		if err != nil {
			return DeliverResult{}, fmt.Errorf("hash source: %w", err)
		}
		if srcHash != "" && !strings.EqualFold(srcHash, computed) {
			return DeliverResult{}, fmt.Errorf("%w: source tree changed (expected %s got %s)", ErrHashMismatch, srcHash, computed)
		}
		srcHash, srcSize = computed, size
	} else {
		srcSize = srcInfo.Size()
	}

	filename := engine.SanitizeFilename(req.Filename)
	if req.Filename == "" {
		filename = engine.SanitizeFilename(filepath.Base(req.SourcePath))
	}

	destType := req.DestType
	if destType == "" {
		destType = domain.DestLocal
	}

	switch destType {
	case domain.DestLocal:
		root := req.LocalRoot
		if root == "" {
			root = filepath.Dir(req.SourcePath)
		}
		dir, err := domain.SafeJoin(root, req.DestSubpath)
		if err != nil {
			return DeliverResult{}, err
		}
		dst := filepath.Join(dir, filename)
		return moveAndVerify(req.SourcePath, dst, srcHash)

	case domain.DestSuiteInbox:
		// If TargetNodeURL is provided, stream over mesh to the node hosting SUITE_DATA_ROOT.
		if strings.TrimSpace(req.TargetNodeURL) != "" {
			return pushAnyToNode(ctx, req, filename, srcHash, srcSize, isDir)
		}
		dir, err := domain.ResolveSuiteInboxPath(req.SuiteDataRoot, req.SuiteApp, req.DestSubpath)
		if err != nil {
			return DeliverResult{}, err
		}
		dst := filepath.Join(dir, filename)
		return moveAndVerify(req.SourcePath, dst, srcHash)

	case domain.DestMount:
		mountBase := strings.TrimSpace(req.DestTarget)
		if mountBase == "" {
			return DeliverResult{}, errors.New("mount destination requires destTarget path")
		}
		st, err := os.Stat(mountBase)
		if err != nil || !st.IsDir() {
			return DeliverResult{}, fmt.Errorf("mount path %q is unavailable", mountBase)
		}
		dir, err := domain.SafeJoin(mountBase, req.DestSubpath)
		if err != nil {
			return DeliverResult{}, err
		}
		dst := filepath.Join(dir, filename)
		return moveAndVerify(req.SourcePath, dst, srcHash)

	case domain.DestNode:
		if strings.TrimSpace(req.TargetNodeURL) == "" {
			return DeliverResult{}, errors.New("node destination requires targetNodeUrl")
		}
		return pushAnyToNode(ctx, req, filename, srcHash, srcSize, isDir)

	case domain.DestRclone:
		return deliverRclone(ctx, req, filename, srcHash, srcSize)

	default:
		return DeliverResult{}, fmt.Errorf("unsupported destination type: %s", destType)
	}
}

func moveAndVerify(srcPath, dstPath, expectedHash string) (DeliverResult, error) {
	if st, err := os.Lstat(srcPath); err == nil && st.IsDir() {
		return moveTreeAndVerify(srcPath, dstPath, expectedHash)
	}
	if err := os.MkdirAll(filepath.Dir(dstPath), 0o750); err != nil {
		return DeliverResult{}, err
	}
	cleanSrc := filepath.Clean(srcPath)
	cleanDst := filepath.Clean(dstPath)

	if cleanSrc != cleanDst {
		tmpDst := cleanDst + ".enxame.tmp"
		if err := copyFile(cleanSrc, tmpDst); err != nil {
			_ = os.Remove(tmpDst)
			return DeliverResult{}, err
		}
		if err := os.Rename(tmpDst, cleanDst); err != nil {
			_ = os.Remove(tmpDst)
			return DeliverResult{}, err
		}
	}

	gotHash, size, err := engine.HashFileSHA256(cleanDst)
	if err != nil {
		return DeliverResult{}, fmt.Errorf("verify destination hash: %w", err)
	}
	if !strings.EqualFold(gotHash, expectedHash) {
		_ = os.Remove(cleanDst)
		return DeliverResult{}, fmt.Errorf("%w: expected %s got %s", ErrHashMismatch, expectedHash, gotHash)
	}

	if cleanSrc != cleanDst {
		_ = os.Remove(cleanSrc)
	}
	return DeliverResult{
		FinalPath: cleanDst,
		SHA256:    gotHash,
		Bytes:     size,
	}, nil
}

// moveTreeAndVerify moves a whole download directory (multi-file torrent) to dstPath.
// It renames when possible (same filesystem) and falls back to a verified copy.
// An existing destination is never merged into: a free " (n)" suffix is chosen.
func moveTreeAndVerify(srcPath, dstPath, expectedHash string) (DeliverResult, error) {
	cleanSrc := filepath.Clean(srcPath)
	cleanDst, err := uniquePath(filepath.Clean(dstPath))
	if err != nil {
		return DeliverResult{}, err
	}
	if err := os.MkdirAll(filepath.Dir(cleanDst), 0o750); err != nil {
		return DeliverResult{}, err
	}
	if err := os.Rename(cleanSrc, cleanDst); err != nil {
		tmpDst := cleanDst + ".enxame.tmp"
		_ = os.RemoveAll(tmpDst)
		if err := copyTree(cleanSrc, tmpDst); err != nil {
			_ = os.RemoveAll(tmpDst)
			return DeliverResult{}, err
		}
		if err := os.Rename(tmpDst, cleanDst); err != nil {
			_ = os.RemoveAll(tmpDst)
			return DeliverResult{}, err
		}
		defer os.RemoveAll(cleanSrc)
	}
	gotHash, size, err := engine.HashPathSHA256(cleanDst)
	if err != nil {
		return DeliverResult{}, fmt.Errorf("verify destination tree: %w", err)
	}
	if !strings.EqualFold(gotHash, expectedHash) {
		return DeliverResult{}, fmt.Errorf("%w: expected %s got %s", ErrHashMismatch, expectedHash, gotHash)
	}
	return DeliverResult{FinalPath: cleanDst, SHA256: gotHash, Bytes: size}, nil
}

func uniquePath(p string) (string, error) {
	if _, err := os.Lstat(p); os.IsNotExist(err) {
		return p, nil
	}
	for i := 2; i < 1000; i++ {
		cand := fmt.Sprintf("%s (%d)", p, i)
		if _, err := os.Lstat(cand); os.IsNotExist(err) {
			return cand, nil
		}
	}
	return "", fmt.Errorf("no free destination name for %s", p)
}

func copyTree(src, dst string) error {
	files, err := engine.ListTreeFiles(src)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(dst, 0o750); err != nil {
		return err
	}
	for _, rel := range files {
		from := filepath.Join(src, filepath.FromSlash(rel))
		to := filepath.Join(dst, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(to), 0o750); err != nil {
			return err
		}
		if err := copyFile(from, to); err != nil {
			return err
		}
	}
	return nil
}

// pushAnyToNode streams a file, or every file of a directory tree, to a peer node.
// Each file is verified by the receiver; the tree keeps its layout under
// <destSubpath>/<dirname>/.
func pushAnyToNode(ctx context.Context, req DeliverRequest, filename, srcHash string, srcSize int64, isDir bool) (DeliverResult, error) {
	if !isDir {
		return pushToNode(ctx, req, filename, srcHash, srcSize)
	}
	files, err := engine.ListTreeFiles(req.SourcePath)
	if err != nil {
		return DeliverResult{}, err
	}
	if len(files) == 0 {
		return DeliverResult{}, errors.New("download directory is empty")
	}
	baseSub := strings.Trim(filepath.ToSlash(filepath.Join(req.DestSubpath, filename)), "/")
	var root string
	for _, rel := range files {
		fileReq := req
		fileReq.SourcePath = filepath.Join(req.SourcePath, filepath.FromSlash(rel))
		relDir := filepath.ToSlash(filepath.Dir(rel))
		fileReq.DestSubpath = baseSub
		if relDir != "." {
			fileReq.DestSubpath = baseSub + "/" + relDir
		}
		digest, size, err := engine.HashFileSHA256(fileReq.SourcePath)
		if err != nil {
			return DeliverResult{}, err
		}
		res, err := pushToNode(ctx, fileReq, engine.SanitizeFilename(filepath.Base(rel)), digest, size)
		if err != nil {
			return DeliverResult{}, fmt.Errorf("%s: %w", rel, err)
		}
		if root == "" {
			root = strings.TrimSuffix(filepath.ToSlash(res.FinalPath), "/"+rel)
		}
	}
	_ = os.RemoveAll(req.SourcePath)
	return DeliverResult{FinalPath: root, SHA256: srcHash, Bytes: srcSize}, nil
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()

	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o640)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		return err
	}
	if err := out.Sync(); err != nil {
		_ = out.Close()
		return err
	}
	return out.Close()
}

func pushToNode(ctx context.Context, req DeliverRequest, filename, srcHash string, srcSize int64) (DeliverResult, error) {
	client := req.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 10 * time.Minute}
	}
	f, err := os.Open(req.SourcePath)
	if err != nil {
		return DeliverResult{}, err
	}
	defer f.Close()

	endpoint := strings.TrimRight(req.TargetNodeURL, "/") + "/agent/v1/receive"
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, f)
	if err != nil {
		return DeliverResult{}, err
	}
	httpReq.ContentLength = srcSize
	httpReq.Header.Set("Content-Type", "application/octet-stream")
	if req.TargetNodeToken != "" {
		httpReq.Header.Set("Authorization", "Bearer "+req.TargetNodeToken)
	}
	httpReq.Header.Set("X-Content-SHA256", srcHash)
	httpReq.Header.Set("X-Enxame-Filename", filename)
	httpReq.Header.Set("X-Enxame-Dest-Type", string(req.DestType))
	httpReq.Header.Set("X-Enxame-Dest-Target", req.DestTarget)
	httpReq.Header.Set("X-Enxame-Dest-Subpath", req.DestSubpath)
	httpReq.Header.Set("X-Enxame-Suite-App", req.SuiteApp)

	resp, err := client.Do(httpReq)
	if err != nil {
		return DeliverResult{}, fmt.Errorf("transfer to node %s: %w", req.TargetNodeURL, err)
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
	if err != nil {
		return DeliverResult{}, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return DeliverResult{}, fmt.Errorf("target node HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}

	var res DeliverResult
	if err := json.Unmarshal(body, &res); err != nil {
		return DeliverResult{}, fmt.Errorf("decode target node response: %w", err)
	}
	if !strings.EqualFold(res.SHA256, srcHash) {
		return DeliverResult{}, fmt.Errorf("%w: remote returned %s, expected %s", ErrHashMismatch, res.SHA256, srcHash)
	}
	_ = os.Remove(req.SourcePath)
	return res, nil
}

func deliverRclone(ctx context.Context, req DeliverRequest, filename, srcHash string, srcSize int64) (DeliverResult, error) {
	remote := strings.TrimSpace(req.DestTarget)
	if remote == "" || strings.HasPrefix(remote, "-") || !strings.Contains(remote, ":") {
		return DeliverResult{}, fmt.Errorf("invalid rclone remote target %q (expected remote:path)", remote)
	}
	bin := req.RcloneBin
	if bin == "" {
		found, err := exec.LookPath("rclone")
		if err != nil {
			return DeliverResult{}, errors.New("rclone binary not found on this node")
		}
		bin = found
	}
	sub := strings.Trim(strings.ReplaceAll(req.DestSubpath, "\\", "/"), "/")
	targetPath := strings.TrimRight(remote, "/")
	if sub != "" {
		targetPath += "/" + sub
	}
	targetPath += "/" + filename

	verb := "copyto"
	if st, err := os.Stat(req.SourcePath); err == nil && st.IsDir() {
		verb = "copy"
	}
	cmd := exec.CommandContext(ctx, bin, verb, "--checksum", "--", req.SourcePath, targetPath)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return DeliverResult{}, fmt.Errorf("rclone %s failed: %w (%s)", verb, err, strings.TrimSpace(string(out)))
	}
	return DeliverResult{
		FinalPath: targetPath,
		SHA256:    srcHash,
		Bytes:     srcSize,
	}, nil
}

// ReceiveConfig defines where an enxame-node stores incoming transferred files.
type ReceiveConfig struct {
	LocalRoot     string
	SuiteDataRoot string
	DestType      domain.DestinationType
	DestTarget    string
	DestSubpath   string
	SuiteApp      string
	Filename      string
	ExpectedHash  string
}

// ReceiveStream writes an incoming HTTP body to a temp file, verifies SHA-256, and atomically moves it.
func ReceiveStream(body io.Reader, cfg ReceiveConfig) (DeliverResult, error) {
	filename := engine.SanitizeFilename(cfg.Filename)

	var destDir string
	var err error
	switch cfg.DestType {
	case domain.DestSuiteInbox:
		destDir, err = domain.ResolveSuiteInboxPath(cfg.SuiteDataRoot, cfg.SuiteApp, cfg.DestSubpath)
	case domain.DestMount:
		if strings.TrimSpace(cfg.DestTarget) == "" {
			return DeliverResult{}, errors.New("mount receive requires destTarget")
		}
		destDir, err = domain.SafeJoin(cfg.DestTarget, cfg.DestSubpath)
	default:
		destDir, err = domain.SafeJoin(cfg.LocalRoot, cfg.DestSubpath)
	}
	if err != nil {
		return DeliverResult{}, err
	}
	if err := os.MkdirAll(destDir, 0o750); err != nil {
		return DeliverResult{}, err
	}

	finalPath := filepath.Join(destDir, filename)
	tmpPath := finalPath + ".enxame.tmp"

	f, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o640)
	if err != nil {
		return DeliverResult{}, err
	}

	h := sha256.New()
	n, copyErr := io.Copy(io.MultiWriter(f, h), body)
	syncErr := f.Sync()
	closeErr := f.Close()
	if copyErr != nil {
		_ = os.Remove(tmpPath)
		return DeliverResult{}, copyErr
	}
	if syncErr != nil {
		_ = os.Remove(tmpPath)
		return DeliverResult{}, syncErr
	}
	if closeErr != nil {
		_ = os.Remove(tmpPath)
		return DeliverResult{}, closeErr
	}

	gotHash := hex.EncodeToString(h.Sum(nil))
	if exp := strings.ToLower(strings.TrimSpace(cfg.ExpectedHash)); exp != "" && exp != gotHash {
		_ = os.Remove(tmpPath)
		return DeliverResult{}, fmt.Errorf("%w: expected %s got %s", ErrHashMismatch, exp, gotHash)
	}

	if err := os.Rename(tmpPath, finalPath); err != nil {
		_ = os.Remove(tmpPath)
		return DeliverResult{}, err
	}

	// Re-verify final file hash after atomic rename.
	verifiedHash, size, err := engine.HashFileSHA256(finalPath)
	if err != nil {
		return DeliverResult{}, err
	}
	if verifiedHash != gotHash {
		_ = os.Remove(finalPath)
		return DeliverResult{}, ErrHashMismatch
	}

	return DeliverResult{
		FinalPath: finalPath,
		SHA256:    verifiedHash,
		Bytes:     maxInt64(size, n),
	}, nil
}

func maxInt64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}
