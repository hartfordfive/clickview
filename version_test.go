package main

import (
	"regexp"
	"testing"
)

func TestVersionFromFile(t *testing.T) {
	if !regexp.MustCompile(`^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$`).MatchString(Version) {
		t.Fatalf("VERSION.txt should hold a semver like 0.1.0, got %q", Version)
	}
}

func TestBuildInfoFallbacks(t *testing.T) {
	old := commit
	defer func() { commit = old }()

	commit = "abc1234"
	if got := buildInfo().Commit; got != "abc1234" {
		t.Fatalf("ldflags commit should win, got %q", got)
	}
	commit = ""
	if got := buildInfo().Commit; got == "" {
		t.Fatal("commit should fall back to VCS info or \"unknown\", got empty")
	}
}
