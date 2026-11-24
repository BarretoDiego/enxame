package domain

import (
	"errors"
	"fmt"
	"math"
	"sort"
	"strings"
)

var (
	// ErrNoEligibleNode indicates no online node satisfied the placement constraints.
	ErrNoEligibleNode = errors.New("no eligible online node available")
	// ErrTargetNodeNotFound indicates a manually requested node ID does not exist.
	ErrTargetNodeNotFound = errors.New("target node not found")
	// ErrTargetNodeOffline indicates a manually requested node is not online.
	ErrTargetNodeOffline = errors.New("target node is not online")
)

// PlacementRequest captures the inputs used to choose one or more execution nodes.
type PlacementRequest struct {
	Mode           PlacementMode
	TargetNodeID   string
	TargetNodeIDs  []string
	EstimatedBytes uint64
	SafetyMarginB  uint64
	RequiredTag    string
}

// NodeScore holds a node and its computed suitability score (higher is better).
type NodeScore struct {
	Node  Node
	Score float64
}

// SelectNodes returns the chosen node(s) for a job according to req.Mode.
// - manual: returns exactly [targetNode]
// - freest: returns [bestScoringOnlineNode]
// - fanout: returns all matching online nodes (or all requested targetNodeIDs that are online)
func SelectNodes(req PlacementRequest, nodes []Node) ([]Node, error) {
	mode := req.Mode
	if mode == "" {
		mode = PlacementFreest
	}

	switch mode {
	case PlacementManual:
		if strings.TrimSpace(req.TargetNodeID) == "" {
			return nil, fmt.Errorf("%w: targetNodeId is required for manual placement", ErrTargetNodeNotFound)
		}
		for _, n := range nodes {
			if n.ID == req.TargetNodeID {
				if n.Status != NodeOnline {
					return nil, fmt.Errorf("%w: %s (%s)", ErrTargetNodeOffline, n.Name, n.Status)
				}
				if !hasEnoughDisk(n, req.EstimatedBytes, req.SafetyMarginB) {
					return nil, fmt.Errorf("%w: node %s lacks free disk space", ErrNoEligibleNode, n.Name)
				}
				return []Node{n}, nil
			}
		}
		return nil, fmt.Errorf("%w: %s", ErrTargetNodeNotFound, req.TargetNodeID)

	case PlacementFreest:
		scored := RankNodes(req, nodes)
		if len(scored) == 0 {
			return nil, ErrNoEligibleNode
		}
		return []Node{scored[0].Node}, nil

	case PlacementFanout:
		wanted := make(map[string]struct{}, len(req.TargetNodeIDs))
		for _, id := range req.TargetNodeIDs {
			if trimmed := strings.TrimSpace(id); trimmed != "" {
				wanted[trimmed] = struct{}{}
			}
		}
		if req.TargetNodeID != "" {
			wanted[strings.TrimSpace(req.TargetNodeID)] = struct{}{}
		}

		var eligible []Node
		for _, n := range nodes {
			if n.Status != NodeOnline {
				continue
			}
			if len(wanted) > 0 {
				if _, ok := wanted[n.ID]; !ok {
					continue
				}
			}
			if req.RequiredTag != "" && !hasTag(n, req.RequiredTag) {
				continue
			}
			if !hasEnoughDisk(n, req.EstimatedBytes, req.SafetyMarginB) {
				continue
			}
			eligible = append(eligible, n)
		}
		if len(eligible) == 0 {
			return nil, ErrNoEligibleNode
		}
		sort.Slice(eligible, func(i, j int) bool { return eligible[i].ID < eligible[j].ID })
		return eligible, nil

	default:
		return nil, fmt.Errorf("unsupported placement mode: %s", mode)
	}
}

// RankNodes filters eligible online nodes and ranks them from freest to busiest.
func RankNodes(req PlacementRequest, nodes []Node) []NodeScore {
	out := make([]NodeScore, 0, len(nodes))
	for _, n := range nodes {
		if n.Status != NodeOnline {
			continue
		}
		if req.RequiredTag != "" && !hasTag(n, req.RequiredTag) {
			continue
		}
		maxConc := n.MaxConcurrent
		if maxConc <= 0 {
			maxConc = 3
		}
		if n.ActiveJobs >= maxConc {
			continue
		}
		if !hasEnoughDisk(n, req.EstimatedBytes, req.SafetyMarginB) {
			continue
		}
		out = append(out, NodeScore{
			Node:  n,
			Score: scoreNode(n, maxConc),
		})
	}

	sort.SliceStable(out, func(i, j int) bool {
		if math.Abs(out[i].Score-out[j].Score) > 1e-9 {
			return out[i].Score > out[j].Score
		}
		if out[i].Node.FreeBytes != out[j].Node.FreeBytes {
			return out[i].Node.FreeBytes > out[j].Node.FreeBytes
		}
		return out[i].Node.ID < out[j].Node.ID
	})
	return out
}

func scoreNode(n Node, maxConc int) float64 {
	// 1. Concurrency headroom (0..1), weight 0.45
	slotScore := float64(maxConc-n.ActiveJobs) / float64(maxConc)

	// 2. Disk headroom: combine ratio + log10(free GB + 1), weight 0.35
	var diskRatio float64
	if n.TotalBytes > 0 {
		diskRatio = float64(n.FreeBytes) / float64(n.TotalBytes)
		if diskRatio > 1 {
			diskRatio = 1
		}
	} else if n.FreeBytes > 0 {
		diskRatio = 0.5
	}
	freeGB := float64(n.FreeBytes) / (1024 * 1024 * 1024)
	absDisk := math.Min(math.Log10(freeGB+1)/3.5, 1.0) // saturates ~3TB
	diskScore := 0.55*diskRatio + 0.45*absDisk

	// 3. Bandwidth headroom (0..1), weight 0.20
	bwScore := 1.0
	if n.MaxRxBps > 0 {
		used := float64(n.RxBps) / float64(n.MaxRxBps)
		if used > 1 {
			used = 1
		}
		bwScore = 1.0 - used
	} else if n.RxBps > 0 {
		// Soft penalty if node is actively saturating >50 MB/s without explicit MaxRxBps
		bwScore = 1.0 / (1.0 + float64(n.RxBps)/(50*1024*1024))
	}

	return 0.45*slotScore + 0.35*diskScore + 0.20*bwScore
}

func hasEnoughDisk(n Node, estimated, margin uint64) bool {
	if estimated == 0 {
		return true
	}
	// If disk telemetry has never been reported (both 0), allow placement rather than deadlocking tests.
	if n.TotalBytes == 0 && n.FreeBytes == 0 {
		return true
	}
	needed := estimated + margin
	if needed < estimated { // overflow guard
		return false
	}
	return n.FreeBytes >= needed
}

func hasTag(n Node, wanted string) bool {
	target := strings.ToLower(strings.TrimSpace(wanted))
	for _, t := range n.Tags {
		if strings.ToLower(strings.TrimSpace(t)) == target {
			return true
		}
	}
	return false
}
