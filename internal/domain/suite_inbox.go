package domain

import (
	"errors"
	"fmt"
	"path/filepath"
	"strings"
)

// suiteAppStorageFolder maps both current SelfStream Hub slugs and legacy folder names
// to their canonical folder under <SUITE_DATA_ROOT> (per docs/storage-layout.md).
var suiteAppStorageFolder = map[string]string{
	"vitrola":       "discoteca",
	"discoteca":     "discoteca",
	"matine":        "cinemateca",
	"cinemateca":    "cinemateca",
	"lume-books":    "biblioteca",
	"biblioteca":    "biblioteca",
	"bau-drive":     "arquivoteca",
	"arquivoteca":   "arquivoteca",
	"revela-photos": "fototeca",
	"fototeca":      "fototeca",
	"folio":         "hemeroteca",
	"hemeroteca":    "hemeroteca",
	"nota-bene":     "caderno",
	"caderno":       "caderno",
	"almanaque":     "agenda",
	"agenda":        "agenda",
	"enxame":        "enxame",
}

// ErrPathTraversal is returned when a relative subpath attempts to escape its root directory.
var ErrPathTraversal = errors.New("path escapes allowed root directory")

// SuiteInboxFolder returns the canonical <SUITE_DATA_ROOT> subfolder for a suite app slug.
func SuiteInboxFolder(appSlug string) (string, bool) {
	folder, ok := suiteAppStorageFolder[strings.ToLower(strings.TrimSpace(appSlug))]
	return folder, ok
}

// ResolveSuiteInboxPath resolves `<suiteDataRoot>/<appFolder>/inbox[/<subpath>]` safely.
func ResolveSuiteInboxPath(suiteDataRoot, appSlug, subpath string) (string, error) {
	root := strings.TrimSpace(suiteDataRoot)
	if root == "" {
		return "", errors.New("SUITE_DATA_ROOT is not configured on this node")
	}
	folder, ok := SuiteInboxFolder(appSlug)
	if !ok {
		return "", fmt.Errorf("unknown suite app for inbox destination: %q", appSlug)
	}
	inboxRoot := filepath.Join(filepath.Clean(root), folder, "inbox")
	if strings.TrimSpace(subpath) == "" {
		return inboxRoot, nil
	}
	return SafeJoin(inboxRoot, subpath)
}

// SafeJoin joins base and rel and guarantees the resulting clean path stays inside base.
func SafeJoin(base, rel string) (string, error) {
	cleanBase := filepath.Clean(base)
	if cleanBase == "" || cleanBase == "." {
		return "", errors.New("base directory must be non-empty")
	}
	if strings.ContainsRune(rel, '\x00') {
		return "", ErrPathTraversal
	}
	trimmed := strings.TrimSpace(rel)
	if trimmed == "" {
		return cleanBase, nil
	}
	if filepath.IsAbs(trimmed) {
		return "", ErrPathTraversal
	}
	joined := filepath.Clean(filepath.Join(cleanBase, trimmed))
	relCheck, err := filepath.Rel(cleanBase, joined)
	if err != nil {
		return "", ErrPathTraversal
	}
	if relCheck == ".." || strings.HasPrefix(relCheck, ".."+string(filepath.Separator)) {
		return "", ErrPathTraversal
	}
	return joined, nil
}
