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
	srcHash := strings.ToLower(strings.TrimSpace(req.ExpectedSHA256))
	var srcSize int64
	if srcHash == "" {
		var err error
		srcHash, srcSize, err = engine.HashFileSHA256(req.SourcePath)
		if err != nil {
			return DeliverResult{}, fmt.Errorf("hash source: %w", err)
		}
	} else {
		st, err := os.Stat(req.SourcePath)
		if err != nil {
			return DeliverResult{}, err
		}
		srcSize = st.Size()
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
			return pushToNode(ctx, req, filename, srcHash, srcSize)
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
		return pushToNode(ctx, req, filename, srcHash, srcSize)

	case domain.DestRclone:
		return deliverRclone(ctx, req, filename, srcHash, srcSize)

	default:
		return DeliverResult{}, fmt.Errorf("unsupported destination type: %s", destType)
	}
}

func moveAndVerify(srcPath, dstPath, expectedHash string) (DeliverResult, error) {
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

	cmd := exec.CommandContext(ctx, bin, "copyto", "--checksum", "--", req.SourcePath, targetPath)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return DeliverResult{}, fmt.Errorf("rclone copyto failed: %w (%s)", err, strings.TrimSpace(string(out)))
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
