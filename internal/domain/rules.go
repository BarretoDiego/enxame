package domain

import (
	"net/url"
	"path"
	"regexp"
	"sort"
	"strings"
)

// RuleMatchInput represents the attributes of a job inspected by the rule engine.
type RuleMatchInput struct {
	Name       string
	Category   string
	SourceType SourceType
	SourceURI  string
}

// RuleResolution holds the destination & placement overrides resolved from a matching rule.
type RuleResolution struct {
	Matched       bool
	RuleID        string
	RuleName      string
	PlacementMode PlacementMode
	TargetNodeID  string
	DestType      DestinationType
	DestTarget    string
	SuiteApp      string
	DestSubpath   string
	MaxSeedRatio  float64
}

// EvaluateRules evaluates enabled rules in ascending Priority order (tie-break by ID)
// and returns the first matching rule's resolution.
func EvaluateRules(in RuleMatchInput, rules []Rule) RuleResolution {
	ordered := make([]Rule, 0, len(rules))
	for _, r := range rules {
		if r.Enabled {
			ordered = append(ordered, r)
		}
	}
	sort.SliceStable(ordered, func(i, j int) bool {
		if ordered[i].Priority != ordered[j].Priority {
			return ordered[i].Priority < ordered[j].Priority
		}
		return ordered[i].ID < ordered[j].ID
	})

	ext := detectExtension(in.Name, in.SourceURI)
	category := strings.ToLower(strings.TrimSpace(in.Category))

	for _, r := range ordered {
		if !ruleMatches(r, in, category, ext) {
			continue
		}
		return RuleResolution{
			Matched:       true,
			RuleID:        r.ID,
			RuleName:      r.Name,
			PlacementMode: r.PlacementMode,
			TargetNodeID:  r.TargetNodeID,
			DestType:      r.DestType,
			DestTarget:    r.DestTarget,
			SuiteApp:      r.SuiteApp,
			DestSubpath:   r.DestSubpath,
			MaxSeedRatio:  r.MaxSeedRatio,
		}
	}
	return RuleResolution{}
}

func ruleMatches(r Rule, in RuleMatchInput, category, ext string) bool {
	hasCriterion := false

	if mc := strings.ToLower(strings.TrimSpace(r.MatchCategory)); mc != "" {
		hasCriterion = true
		if !CategoryMatches(category, mc) {
			return false
		}
	}

	if r.MatchSourceType != "" {
		hasCriterion = true
		if in.SourceType != r.MatchSourceType {
			return false
		}
	}

	if me := strings.TrimSpace(r.MatchExt); me != "" {
		hasCriterion = true
		if ext == "" || !matchesExtList(ext, me) {
			return false
		}
	}

	if mr := strings.TrimSpace(r.MatchRegex); mr != "" {
		hasCriterion = true
		re, err := regexp.Compile(mr)
		if err != nil {
			return false
		}
		if !re.MatchString(in.Name) && !re.MatchString(in.SourceURI) {
			return false
		}
	}

	return hasCriterion
}

func detectExtension(name, rawURI string) string {
	if ext := strings.ToLower(path.Ext(strings.TrimSpace(name))); ext != "" {
		return ext
	}
	if u, err := url.Parse(rawURI); err == nil {
		if ext := strings.ToLower(path.Ext(u.Path)); ext != "" {
			return ext
		}
	}
	return ""
}

func matchesExtList(ext, csv string) bool {
	ext = strings.ToLower(strings.TrimPrefix(ext, "."))
	for _, part := range strings.Split(csv, ",") {
		cand := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(part), "."))
		if cand != "" && cand == ext {
			return true
		}
	}
	return false
}
