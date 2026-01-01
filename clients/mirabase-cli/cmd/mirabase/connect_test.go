package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/connect"
)

func connectEnv(t *testing.T) connect.Env {
	t.Helper()
	return connect.Env{Home: t.TempDir(), GOOS: "linux", Cwd: t.TempDir(), Getenv: func(string) string { return "" }}
}

// Nothing is written without a yes: not on a dry run, not without a terminal, not when the answer is no.
func TestConnectAsksBeforeWriting(t *testing.T) {
	e := connectEnv(t)
	file := filepath.Join(e.Home, ".cursor", "mcp.json")
	o := connect.Options{Host: "cursor", APIURL: "https://api.mirabase.io"}
	run := func(o connect.Options, yes bool, tio connectIO) string {
		t.Helper()
		var out bytes.Buffer
		tio.out = &out
		if code, err := runConnect(e, o, yes, tio); code != 0 || err != nil {
			t.Fatalf("code %d: %v", code, err)
		}
		return out.String()
	}
	missing := func(when string) {
		t.Helper()
		if _, err := os.Stat(file); err == nil {
			t.Fatalf("%s: the file was written", when)
		}
	}
	dry := o
	dry.DryRun = true
	if out := run(dry, true, connectIO{}); !strings.Contains(out, "Cursor: will update  "+file) {
		t.Fatalf("dry run:\n%s", out)
	}
	missing("dry run")
	if out := run(o, false, connectIO{}); !strings.Contains(out, "Run again with --yes") {
		t.Fatalf("no terminal:\n%s", out)
	}
	missing("no terminal")
	if out := run(o, false, connectIO{terminal: true, in: strings.NewReader("n\n")}); !strings.Contains(out, "Nothing was changed.") {
		t.Fatalf("answer no:\n%s", out)
	}
	missing("answer no")
	out := run(o, false, connectIO{terminal: true, in: strings.NewReader("y\n")})
	if !strings.Contains(out, "Cursor: updated  "+file) || !strings.Contains(out, "MIRABASE_API_KEY is not set in this shell") {
		t.Fatalf("answer yes:\n%s", out)
	}
	if b, err := os.ReadFile(file); err != nil || !strings.Contains(string(b), "${env:MIRABASE_API_KEY}") {
		t.Fatalf("%s %v", b, err)
	}
	if out = run(o, true, connectIO{}); !strings.Contains(out, "Cursor: already set") || strings.Contains(out, "Done:") {
		t.Fatalf("second run:\n%s", out)
	}
}

// A host that needs a manual step prints the exact command and exits 0 without running anything.
func TestConnectPrintsTheClaudeCodeCommand(t *testing.T) {
	e := connectEnv(t)
	var out bytes.Buffer
	code, err := runConnect(e, connect.Options{Host: "claude-code", APIURL: "http://127.0.0.1:4010", Tools: "full"}, true, connectIO{out: &out})
	if code != 0 || err != nil {
		t.Fatalf("code %d: %v", code, err)
	}
	want := `      claude mcp add --transport http --scope user mirabase http://127.0.0.1:4010/mcp --header "Authorization: Bearer $MIRABASE_API_KEY"`
	if !strings.Contains(out.String(), "Claude Code: manual step") || !strings.Contains(out.String(), want) {
		t.Fatalf("output:\n%s", out.String())
	}
	if code, err = runConnect(e, connect.Options{Host: "emacs", APIURL: "https://api.mirabase.io"}, true, connectIO{out: &out}); code != 2 || err == nil {
		t.Fatalf("unknown host: code %d, %v", code, err)
	}
}

// A linked config file is shown with where it leads, and a location that failed makes the command exit 1 after the
// others were reported.
func TestConnectShowsLinkTargetsAndFailures(t *testing.T) {
	e := connectEnv(t)
	real := filepath.Join(e.Home, "dotfiles", "mcp.json")
	os.MkdirAll(filepath.Dir(real), 0o755)
	os.WriteFile(real, []byte("{}\n"), 0o644)
	os.MkdirAll(filepath.Join(e.Home, ".cursor"), 0o755)
	if err := os.Symlink(real, filepath.Join(e.Home, ".cursor", "mcp.json")); err != nil {
		t.Skip(err)
	}
	var out bytes.Buffer
	if code, err := runConnect(e, connect.Options{Host: "cursor", APIURL: "https://api.mirabase.io", DryRun: true}, false, connectIO{out: &out}); code != 0 || err != nil {
		t.Fatal(code, err)
	}
	if !strings.Contains(out.String(), filepath.Join(".cursor", "mcp.json")+" -> ") || !strings.Contains(out.String(), filepath.Join("dotfiles", "mcp.json")) {
		t.Fatalf("plan:\n%s", out.String())
	}
	os.MkdirAll(filepath.Join(e.Home, ".codeium", "windsurf"), 0o755)
	os.MkdirAll(filepath.Join(e.Home, ".config", "devin", "mcp_config.json"), 0o755)
	out.Reset()
	code, err := runConnect(e, connect.Options{Host: "windsurf", APIURL: "https://api.mirabase.io"}, true, connectIO{out: &out})
	if code != 1 || err == nil || !strings.Contains(out.String(), "Windsurf: updated") || !strings.Contains(out.String(), "Windsurf: failed") {
		t.Fatalf("code %d, %v\n%s", code, err, out.String())
	}
}
