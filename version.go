package main

import (
	_ "embed"
	"fmt"
	"runtime"
	"runtime/debug"
	"strings"
)

// VERSION.txt at the repo root is the single source of the version number.
// It is compiled into the binary, so `clickview version` works without the file.
//
//go:embed VERSION.txt
var versionFile string

// Version is the trimmed contents of VERSION.txt, e.g. "0.1.0".
var Version = strings.TrimSpace(versionFile)

// Set at build time by the Makefile and Dockerfile:
//
//	go build -ldflags "-X main.commit=$(git rev-parse --short HEAD) -X main.buildDate=..."
//
// When they are empty, buildInfo falls back to the VCS data that Go itself
// records when it builds inside a git checkout, and then to "unknown".
var (
	commit    string
	buildDate string
)

// BuildInfo describes the running binary.
type BuildInfo struct {
	Version   string
	Commit    string
	BuildDate string
	GoVersion string
}

func buildInfo() BuildInfo {
	bi := BuildInfo{Version: Version, Commit: commit, BuildDate: buildDate, GoVersion: runtime.Version()}
	if info, ok := debug.ReadBuildInfo(); ok {
		var rev, when string
		dirty := false
		for _, s := range info.Settings {
			switch s.Key {
			case "vcs.revision":
				rev = s.Value
			case "vcs.time":
				when = s.Value
			case "vcs.modified":
				dirty = s.Value == "true"
			}
		}
		if bi.Commit == "" && rev != "" {
			if len(rev) > 7 {
				rev = rev[:7]
			}
			if dirty {
				rev += "-dirty"
			}
			bi.Commit = rev
		}
		if bi.BuildDate == "" && when != "" {
			bi.BuildDate = when
		}
	}
	if bi.Commit == "" {
		bi.Commit = "unknown"
	}
	if bi.BuildDate == "" {
		bi.BuildDate = "unknown"
	}
	return bi
}

// String is what `clickview version` prints.
func (b BuildInfo) String() string {
	return fmt.Sprintf("clickview %s\n  commit:  %s\n  built:   %s\n  go:      %s", b.Version, b.Commit, b.BuildDate, b.GoVersion)
}
