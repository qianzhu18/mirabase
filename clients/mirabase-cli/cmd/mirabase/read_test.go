package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/pull"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/workspace"
	"github.com/mirabase/mirabase/clients/mirabase-cli/test/fakeserver"
)

// fakeSpace starts the fake server with a few files on main and points the environment at it.
func fakeSpace(t *testing.T) *api.Client {
	t.Helper()
	srv := httptest.NewServer(fakeserver.New(fakeserver.Options{Key: "k"}))
	t.Cleanup(srv.Close)
	t.Setenv("MIRABASE_API_KEY", "k")
	t.Setenv("MIRABASE_API_URL", srv.URL)
	t.Setenv("MIRABASE_STATE_DIR", filepath.Join(t.TempDir(), "state"))
	c := api.New(srv.URL, "k")
	for p, body := range map[string]string{
		"/readme.md": "top", "/notes/plan.md": "the plan", "/notes/笔记/会议 纪要.md": "中文", "/other/x.md": "x",
	} {
		if _, err := c.PutFile(context.Background(), "s", "", p, strings.NewReader(body), int64(len(body)),
			api.PutOptions{MediaType: "text/markdown", Idem: "i" + p}); err != nil {
			t.Fatal(err)
		}
	}
	return c
}

func ls(t *testing.T, c *api.Client, o lsOpts) string {
	t.Helper()
	o.space = "s"
	var out bytes.Buffer
	if err := runLs(context.Background(), c, &out, o); err != nil {
		t.Fatal(err)
	}
	return out.String()
}

func TestLs(t *testing.T) {
	c := fakeSpace(t)
	if got, want := ls(t, c, lsOpts{path: "/"}), "/notes/\n/other/\n/readme.md\n"; got != want {
		t.Fatalf("root:\n%s", got)
	}
	if got, want := ls(t, c, lsOpts{path: "/notes", recursive: true}), "/notes/plan.md\n/notes/笔记/\n/notes/笔记/会议 纪要.md\n"; got != want {
		t.Fatalf("recursive:\n%s", got)
	}
	long := strings.Split(strings.TrimSpace(ls(t, c, lsOpts{path: "/notes", long: true})), "\n")
	if len(long) != 2 {
		t.Fatalf("long: %v", long)
	}
	if f := strings.Fields(long[0]); len(f) != 3 || f[0] != "8" || !strings.HasSuffix(f[1], "Z") || f[2] != "/notes/plan.md" {
		t.Fatalf("long file line: %q", long[0])
	}
	if f := strings.Fields(long[1]); f[0] != "-" || f[2] != "/notes/笔记/" {
		t.Fatalf("long directory line: %q", long[1])
	}
	var n api.TreeNode
	line := strings.TrimSpace(ls(t, c, lsOpts{path: "/notes/笔记", json: true}))
	if err := json.Unmarshal([]byte(line), &n); err != nil || n.Path != "/notes/笔记/会议 纪要.md" || n.ETag == "" || n.Kind != "file" {
		t.Fatalf("json line %q: %v", line, err)
	}
	if !strings.Contains(line, "会议 纪要") {
		t.Fatalf("the name is escaped: %s", line)
	}
	// No branch was created to list.
	if bs, err := c.ListBranches(context.Background(), "s"); err != nil || len(bs) != 0 {
		t.Fatalf("branches: %v %v", bs, err)
	}
}

func TestLsAndCatSayWhatToDoOnAMissingPath(t *testing.T) {
	c := fakeSpace(t)
	err := runLs(context.Background(), c, &bytes.Buffer{}, lsOpts{space: "s", path: "/nope"})
	if err == nil || !strings.Contains(err.Error(), "/nope was not found in Space s") || !strings.Contains(err.Error(), "mirabase ls") {
		t.Fatalf("ls: %v", err)
	}
	if err := runCat(context.Background(), c, &bytes.Buffer{}, &bytes.Buffer{}, catOpts{space: "s", path: "/nope.md", offset: -1}); api.StatusOf(err) != 404 {
		t.Fatalf("cat: %v", err)
	}
}

func TestCat(t *testing.T) {
	c := fakeSpace(t)
	for _, text := range []bool{false, true} {
		var out, errw bytes.Buffer
		if err := runCat(context.Background(), c, &out, &errw, catOpts{space: "s", path: "/notes/笔记/会议 纪要.md", text: text, offset: -1}); err != nil {
			t.Fatal(err)
		}
		if out.String() != "中文" || errw.Len() != 0 {
			t.Fatalf("text=%v: %q %q", text, out.String(), errw.String())
		}
	}
}

// cat --text reads a long text in parts; a part that is not the end says on stderr how to continue.
func TestCatTextWindow(t *testing.T) {
	c := fakeSpace(t)
	body := strings.Repeat("字", 30)
	if _, err := c.PutFile(context.Background(), "s", "", "/long.md", strings.NewReader(body), int64(len(body)),
		api.PutOptions{MediaType: "text/markdown", Idem: "long"}); err != nil {
		t.Fatal(err)
	}
	var out, errw bytes.Buffer
	if err := runCat(context.Background(), c, &out, &errw, catOpts{space: "s", path: "/long.md", text: true, offset: -1, maxChars: 10}); err != nil {
		t.Fatal(err)
	}
	if out.String() != strings.Repeat("字", 10) || errw.String() != "truncated: 10 of 30 characters; continue with --offset 10\n" {
		t.Fatalf("%q / %q", out.String(), errw.String())
	}
	out.Reset()
	errw.Reset()
	if err := runCat(context.Background(), c, &out, &errw, catOpts{space: "s", path: "/long.md", text: true, offset: 10}); err != nil {
		t.Fatal(err)
	}
	if out.String() != strings.Repeat("字", 20) || errw.Len() != 0 {
		t.Fatalf("the rest: %q / %q", out.String(), errw.String())
	}
	// The window flags belong to --text, and their ranges are checked before the server is asked.
	for name, o := range map[string]catOpts{
		"offset without --text":    {space: "s", path: "/long.md", offset: 5},
		"max-chars without --text": {space: "s", path: "/long.md", offset: -1, maxChars: 5},
		"offset too large":         {space: "s", path: "/long.md", text: true, offset: 2000001},
		"max-chars too large":      {space: "s", path: "/long.md", text: true, offset: -1, maxChars: 100001},
		"max-chars negative":       {space: "s", path: "/long.md", text: true, offset: -1, maxChars: -2},
	} {
		if err := runCat(context.Background(), c, &out, &errw, o); err == nil || api.StatusOf(err) != 0 {
			t.Errorf("%s: %v", name, err)
		}
	}
}

// pull through the command: files arrive, nothing is written to the state directory sync uses, and no branch exists.
func TestPullCommand(t *testing.T) {
	c := fakeSpace(t)
	dir := filepath.Join(t.TempDir(), "out")
	code, err := cmdPull(context.Background(), []string{dir, "--space", "s", "--path", "notes/"})
	if code != 0 || err != nil {
		t.Fatalf("code %d: %v", code, err)
	}
	b, err := os.ReadFile(filepath.Join(dir, "笔记", "会议 纪要.md"))
	if err != nil || string(b) != "中文" {
		t.Fatalf("%q %v", b, err)
	}
	if _, err := os.Stat(filepath.Join(dir, pull.ManifestName)); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(os.Getenv("MIRABASE_STATE_DIR")); err == nil {
		t.Fatal("pull wrote to the state directory")
	}
	if bs, _ := c.ListBranches(context.Background(), "s"); len(bs) != 0 {
		t.Fatalf("pull created a branch: %v", bs)
	}
	if code, err = cmdPull(context.Background(), []string{dir, "--space", "s", "--path", "/missing"}); code != 1 || err == nil {
		t.Fatalf("a missing path: code %d, %v", code, err)
	}
}

// A file edited in the directory is kept and reported, in the summary line and in --json; --force overwrites it.
func TestPullCommandKeepsLocalEdits(t *testing.T) {
	fakeSpace(t)
	dir := filepath.Join(t.TempDir(), "out")
	var out bytes.Buffer
	pullTo := func(args ...string) (int, string) {
		t.Helper()
		out.Reset()
		code, _ := runPull(context.Background(), &out, append([]string{dir, "--space", "s", "--path", "/notes"}, args...))
		return code, out.String()
	}
	if code, got := pullTo(); code != 0 || got != "/notes of Space s -> "+dir+": 2 downloaded, 0 unchanged, 0 kept (modified locally), 0 failed\n" {
		t.Fatalf("first: %d %q", code, got)
	}
	edited := filepath.Join(dir, "plan.md")
	os.WriteFile(edited, []byte("my own plan"), 0o644)
	if code, got := pullTo(); code != 0 || !strings.Contains(got, "0 downloaded, 1 unchanged, 1 kept (modified locally), 0 failed") {
		t.Fatalf("second: %d %q", code, got)
	}
	code, got := pullTo("--json")
	var summary struct {
		Downloaded, Unchanged, Failed int
		Kept                          []struct{ Path, Status string }
	}
	if err := json.Unmarshal([]byte(got), &summary); err != nil || code != 0 {
		t.Fatalf("%d %q: %v", code, got, err)
	}
	if summary.Unchanged != 1 || len(summary.Kept) != 1 || summary.Kept[0].Path != "/notes/plan.md" || summary.Kept[0].Status != "kept (modified locally)" {
		t.Fatalf("json: %s", got)
	}
	if b, _ := os.ReadFile(edited); string(b) != "my own plan" {
		t.Fatalf("the edit was overwritten: %q", b)
	}
	if code, got = pullTo("--force"); code != 0 || !strings.Contains(got, "1 downloaded, 1 unchanged, 0 kept (modified locally), 0 failed") {
		t.Fatalf("force: %d %q", code, got)
	}
	if b, _ := os.ReadFile(edited); string(b) != "the plan" {
		t.Fatalf("--force did not restore the server's version: %q", b)
	}
}

func TestPullRefusesASyncDirectory(t *testing.T) {
	fakeSpace(t)
	dir := t.TempDir()
	sd := filepath.Join(os.Getenv("MIRABASE_STATE_DIR"), "abc")
	if err := workspace.SaveMeta(sd, &workspace.Meta{ID: "abc", Dir: dir, Space: "s", Mode: "sync", Branch: "br_1"}); err != nil {
		t.Fatal(err)
	}
	for _, d := range []string{dir, filepath.Join(dir, "sub")} {
		code, err := cmdPull(context.Background(), []string{d, "--space", "s"})
		if code != 1 || err == nil || !strings.Contains(err.Error(), "mirabase sync") {
			t.Fatalf("%s: code %d, %v", d, code, err)
		}
	}
	if ents, _ := os.ReadDir(dir); len(ents) != 0 {
		t.Fatalf("something was written: %v", ents)
	}
}

// --offset and --max-chars are checked as given: a value out of range, zero included, is a usage error (exit 2),
// not a request the server answers with a 422 and not silently "not given".
func TestCatFlagsAreChecked(t *testing.T) {
	for _, args := range [][]string{
		{"/a.md", "--space", "s", "--text", "--max-chars", "0"},
		{"/a.md", "--space", "s", "--text", "--max-chars", "100001"},
		{"/a.md", "--space", "s", "--text", "--offset", "-1"},
		{"/a.md", "--space", "s", "--text", "--offset", "2000001"},
		{"/a.md", "--space", "s", "--offset", "5"},
		{"/a.md", "--space", "s", "--max-chars", "5"},
		{"--space", "s"},
	} {
		_, err := parseCat(args)
		var usage usageError
		if !errors.As(err, &usage) {
			t.Errorf("%v: %v", args, err)
		}
	}
	if code := exitCode(usageError{errors.New("x")}, 0); code != 2 {
		t.Fatalf("a usage error exits %d", code)
	}
	o, err := parseCat([]string{"notes/a.md", "--space", "s", "--text", "--offset", "0", "--max-chars", "100000"})
	if err != nil || o.path != "/notes/a.md" || o.offset != 0 || o.maxChars != 100000 || !o.text {
		t.Fatalf("%+v %v", o, err)
	}
	if o, err = parseCat([]string{"/a.md", "--space", "s"}); err != nil || o.offset != -1 || o.maxChars != 0 {
		t.Fatalf("not given: %+v %v", o, err)
	}
}

// ls prints a name with control characters quoted and escaped; --json carries it as JSON already does.
func TestLsEscapesControlCharacters(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode(api.TreePage{Data: []api.TreeNode{{Path: "/a\x1b[2J.md", Name: "a", Kind: "file"}, {Path: "/笔 记", Name: "笔 记", Kind: "dir"}}})
	}))
	defer srv.Close()
	c := api.New(srv.URL, "k")
	for _, long := range []bool{false, true} {
		got := ls(t, c, lsOpts{path: "/", long: long})
		if strings.Contains(got, "\x1b") || !strings.Contains(got, `"/a\x1b[2J.md"`) || !strings.Contains(got, "/笔 记/\n") {
			t.Fatalf("long=%v: %q", long, got)
		}
	}
	if got := ls(t, c, lsOpts{path: "/", json: true}); strings.Contains(got, "\x1b") || !strings.Contains(got, `"path":"/a\u001b[2J.md"`) {
		t.Fatalf("json: %q", got)
	}
}
