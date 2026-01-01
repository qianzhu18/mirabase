package gitws_test

import (
	"context"
	"crypto/sha256"
	"fmt"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/gitws"
	"github.com/mirabase/mirabase/clients/mirabase-cli/test/fakeserver"
)

func TestStripCredentials(t *testing.T) {
	for in, want := range map[string]string{
		"https://user:tok@example.com/r.git":           "https://example.com/r.git",
		"https://x-oauth:ghp_1@example.com/r.git":      "https://example.com/r.git",
		"ssh://git:pw@example.com/r.git":               "ssh://git@example.com/r.git",
		"git@example.com:team/r.git":                   "git@example.com:team/r.git",
		"https://example.com/r.git?token=abc&ref=main": "https://example.com/r.git?ref=main",
		"/srv/git/r.git":                               "/srv/git/r.git",
	} {
		if got := gitws.StripCredentials(in); got != want {
			t.Errorf("%s: got %s", in, got)
		}
	}
}

func run(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "GIT_AUTHOR_NAME=a", "GIT_AUTHOR_EMAIL=a@x", "GIT_COMMITTER_NAME=a",
		"GIT_COMMITTER_EMAIL=a@x", "GIT_CONFIG_GLOBAL=/dev/null")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func write(t *testing.T, dir, rel, body string) {
	t.Helper()
	p := filepath.Join(dir, rel)
	os.MkdirAll(filepath.Dir(p), 0o755)
	if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

// hash digests the working tree independently of the code under test: path, type, executable bit and content.
func hash(t *testing.T, dir string) string {
	t.Helper()
	var lines []string
	for _, p := range strings.Split(run(t, dir, "ls-files", "-co", "--exclude-standard"), "\n") {
		fi, err := os.Lstat(filepath.Join(dir, p))
		if err != nil {
			continue
		}
		if fi.Mode()&os.ModeSymlink != 0 {
			tg, _ := os.Readlink(filepath.Join(dir, p))
			lines = append(lines, "l "+p+" "+tg)
			continue
		}
		b, _ := os.ReadFile(filepath.Join(dir, p))
		lines = append(lines, fmt.Sprintf("f %s %o %x", p, fi.Mode().Perm()&0o111, sha256.Sum256(b)))
	}
	sort.Strings(lines)
	return strings.Join(lines, "\n")
}

type rig struct {
	g   *gitws.Client
	api *api.Client
	url string
}

func newRig(t *testing.T) *rig {
	t.Helper()
	t.Setenv("GIT_CONFIG_GLOBAL", "/dev/null")
	srv := httptest.NewServer(fakeserver.New(fakeserver.Options{Key: "k"}))
	t.Cleanup(srv.Close)
	c := api.New(srv.URL, "k")
	b, err := c.CreateBranch(context.Background(), "s", api.CreateBranchRequest{Name: "git"}, "")
	if err != nil {
		t.Fatal(err)
	}
	return &rig{g: &gitws.Client{API: c, Space: "s", Branch: b.ID}, api: c, url: srv.URL}
}

func repo(t *testing.T) string {
	t.Helper()
	d := t.TempDir()
	run(t, d, "init", "-q", "-b", "main")
	write(t, d, ".gitignore", ".env\n*.log\n")
	write(t, d, "a.txt", "one\n")
	write(t, d, "dir/b.txt", "two\n")
	write(t, d, "gone.txt", "bye\n")
	run(t, d, "add", ".")
	run(t, d, "commit", "-qm", "first")
	return d
}

func save(t *testing.T, r *rig, dir, name string, o gitws.SaveOptions) (string, *gitws.State) {
	t.Helper()
	o.Name = name
	cp, st, err := r.g.Save(context.Background(), dir, o)
	if err != nil {
		t.Fatal(err)
	}
	return cp.ID, st
}

func same(t *testing.T, src, dst string) {
	t.Helper()
	if a, b := run(t, src, "rev-parse", "HEAD"), run(t, dst, "rev-parse", "HEAD"); a != b {
		t.Fatalf("HEAD: %s %s", a, b)
	}
	if a, b := run(t, src, "status", "--porcelain"), run(t, dst, "status", "--porcelain"); a != b {
		t.Fatalf("status:\n%s\n--\n%s", a, b)
	}
	if a, b := hash(t, src), hash(t, dst); a != b {
		t.Fatalf("working tree:\n%s\n--\n%s", a, b)
	}
}

func TestRoundTripDirtyMultiBranch(t *testing.T) {
	r := newRig(t)
	d := repo(t)
	run(t, d, "switch", "-qc", "feature")
	write(t, d, "f.txt", "feature\n")
	run(t, d, "add", ".")
	run(t, d, "commit", "-qm", "feature")
	run(t, d, "switch", "-q", "main")
	write(t, d, "a.txt", "changed\n")
	os.Remove(filepath.Join(d, "gone.txt"))
	write(t, d, "new/dir/u.txt", "untracked\n")
	os.Chmod(filepath.Join(d, "dir/b.txt"), 0o755)
	os.Symlink("a.txt", filepath.Join(d, "lnk"))
	write(t, d, ".env", "SECRET=1\n")
	write(t, d, "x.log", "log\n")
	id, _ := save(t, r, d, "c1", gitws.SaveOptions{})

	// No branch given: a fresh sandbox knows only the checkpoint id.
	dst := filepath.Join(t.TempDir(), "r")
	g := &gitws.Client{API: r.api, Space: "s"}
	if _, err := g.Restore(context.Background(), id, dst); err != nil {
		t.Fatal(err)
	}
	same(t, d, dst)
	if a := run(t, d, "rev-parse", "feature"); a != run(t, dst, "rev-parse", "feature") {
		t.Fatal("the feature branch was not restored")
	}
	if got := run(t, dst, "symbolic-ref", "HEAD"); got != "refs/heads/main" {
		t.Fatal(got)
	}
	for _, f := range []string{".env", "x.log"} {
		if _, err := os.Stat(filepath.Join(dst, f)); err == nil {
			t.Fatalf("%s must not be saved", f)
		}
	}
}

func TestStagedBecomesUnstaged(t *testing.T) {
	r := newRig(t)
	d := repo(t)
	write(t, d, "staged.txt", "s\n")
	write(t, d, "a.txt", "changed\n")
	run(t, d, "add", ".")
	id, _ := save(t, r, d, "c", gitws.SaveOptions{})
	dst := filepath.Join(t.TempDir(), "r")
	if _, err := r.g.Restore(context.Background(), id, dst); err != nil {
		t.Fatal(err)
	}
	if a, b := hash(t, d), hash(t, dst); a != b {
		t.Fatalf("working tree:\n%s\n--\n%s", a, b)
	}
	if got := run(t, dst, "status", "--porcelain"); got != "M a.txt\n?? staged.txt" {
		t.Fatalf("everything must be unstaged after a restore: %q", got)
	}
}

func TestIncrementalChain(t *testing.T) {
	r := newRig(t)
	d := repo(t)
	_, st := save(t, r, d, "c1", gitws.SaveOptions{})
	if len(st.Bundles) != 1 {
		t.Fatal(len(st.Bundles))
	}
	first := st.Bundles[0].Size

	// No new commits: the chain does not grow.
	_, st = save(t, r, d, "c2", gitws.SaveOptions{})
	if len(st.Bundles) != 1 {
		t.Fatal(len(st.Bundles))
	}

	write(t, d, "a.txt", "next\n")
	run(t, d, "commit", "-qam", "second")
	_, st = save(t, r, d, "c3", gitws.SaveOptions{})
	if len(st.Bundles) != 2 {
		t.Fatal(len(st.Bundles))
	}

	// Only an annotated tag is added: the tag object can travel only in a bundle.
	run(t, d, "-c", "user.name=a", "-c", "user.email=a@x", "tag", "-a", "v1", "-m", "v1", "HEAD~1")
	id, st := save(t, r, d, "c4", gitws.SaveOptions{})
	if len(st.Bundles) != 3 {
		t.Fatal(len(st.Bundles))
	}
	if st.Bundles[2].Size >= first {
		t.Fatalf("an incremental bundle must not be larger than the full one: %d >= %d", st.Bundles[2].Size, first)
	}
	dst := filepath.Join(t.TempDir(), "r")
	if _, err := r.g.Restore(context.Background(), id, dst); err != nil {
		t.Fatal(err)
	}
	same(t, d, dst)
	if a, b := run(t, d, "rev-parse", "v1"), run(t, dst, "rev-parse", "v1"); a != b {
		t.Fatal(a, b)
	}
}

func TestDetachedHeadCommitSurvives(t *testing.T) {
	r := newRig(t)
	d := repo(t)
	save(t, r, d, "c1", gitws.SaveOptions{})
	run(t, d, "checkout", "-q", "--detach")
	write(t, d, "a.txt", "detached\n")
	run(t, d, "commit", "-qam", "detached")
	id, st := save(t, r, d, "c2", gitws.SaveOptions{})
	if st.Ref != "" {
		t.Fatal(st.Ref)
	}
	dst := filepath.Join(t.TempDir(), "r")
	if _, err := r.g.Restore(context.Background(), id, dst); err != nil {
		t.Fatal(err)
	}
	same(t, d, dst)
}

func TestRewrittenHistory(t *testing.T) {
	r := newRig(t)
	d := repo(t)
	save(t, r, d, "c1", gitws.SaveOptions{})
	run(t, d, "commit", "--amend", "-qm", "rewritten")
	id, _ := save(t, r, d, "c2", gitws.SaveOptions{})
	dst := filepath.Join(t.TempDir(), "r")
	if _, err := r.g.Restore(context.Background(), id, dst); err != nil {
		t.Fatal(err)
	}
	same(t, d, dst)
}

func TestUnbornRepoAndNestedRepo(t *testing.T) {
	r := newRig(t)
	d := t.TempDir()
	run(t, d, "init", "-q", "-b", "trunk")
	write(t, d, "a.txt", "x\n")
	write(t, d, "nested/f.txt", "y\n")
	run(t, filepath.Join(d, "nested"), "init", "-q")
	id, _ := save(t, r, d, "c", gitws.SaveOptions{})
	dst := filepath.Join(t.TempDir(), "r")
	if _, err := r.g.Restore(context.Background(), id, dst); err != nil {
		t.Fatal(err)
	}
	if got := run(t, dst, "symbolic-ref", "HEAD"); got != "refs/heads/trunk" {
		t.Fatal(got)
	}
	if b, _ := os.ReadFile(filepath.Join(dst, "a.txt")); string(b) != "x\n" {
		t.Fatal(string(b))
	}
}

func TestIncludeIgnoredAndUnignoredEnv(t *testing.T) {
	r := newRig(t)
	d := repo(t)
	write(t, d, ".env", "IGNORED\n")
	write(t, d, "sub/.env.local", "NOT_IGNORED_BUT_SECRET\n")
	write(t, d, ".env.example", "OK\n")
	id, _ := save(t, r, d, "c1", gitws.SaveOptions{})
	dst := filepath.Join(t.TempDir(), "r")
	if _, err := r.g.Restore(context.Background(), id, dst); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dst, "sub/.env.local")); err == nil {
		t.Fatal("an unignored .env.local must not be saved by default")
	}
	if _, err := os.Stat(filepath.Join(dst, ".env.example")); err != nil {
		t.Fatal(".env.example must be saved")
	}

	id, _ = save(t, r, d, "c2", gitws.SaveOptions{IncludeIgnored: true})
	dst = filepath.Join(t.TempDir(), "r")
	if _, err := r.g.Restore(context.Background(), id, dst); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(filepath.Join(dst, ".env")); string(b) != "IGNORED\n" {
		t.Fatal(string(b))
	}
}

func TestLargeBundleSplitsIntoObjects(t *testing.T) {
	r := newRig(t)
	d := repo(t)
	big := make([]byte, gitws.ObjectChunk+1<<20)
	for i := range big {
		big[i] = byte(i * 2654435761 >> 13)
	}
	sum := sha256.Sum256(big)
	for i := range big { // chained hashes, so zlib cannot shrink it
		if i%32 == 0 {
			sum = sha256.Sum256(sum[:])
		}
		big[i] = sum[i%32]
	}
	if err := os.WriteFile(filepath.Join(d, "big.bin"), big, 0o644); err != nil {
		t.Fatal(err)
	}
	run(t, d, "add", ".")
	run(t, d, "commit", "-qm", "big")
	id, st := save(t, r, d, "c", gitws.SaveOptions{})
	if len(st.Bundles[0].Objects) < 2 {
		t.Fatalf("not split: %d objects", len(st.Bundles[0].Objects))
	}
	dst := filepath.Join(t.TempDir(), "r")
	if _, err := r.g.Restore(context.Background(), id, dst); err != nil {
		t.Fatal(err)
	}
	same(t, d, dst)
}

func TestWorktree(t *testing.T) {
	r := newRig(t)
	d := repo(t)
	run(t, d, "switch", "-qc", "feature")
	write(t, d, "f.txt", "feature\n")
	run(t, d, "add", ".")
	run(t, d, "commit", "-qm", "feature")
	run(t, d, "switch", "-q", "main")
	id, _ := save(t, r, d, "c", gitws.SaveOptions{})
	dst := filepath.Join(t.TempDir(), "wt")
	base, err := r.g.Worktree(context.Background(), id, dst, "feature")
	if err != nil {
		t.Fatal(err)
	}
	if got := run(t, dst, "rev-parse", "--abbrev-ref", "HEAD"); got != "feature" {
		t.Fatal(got)
	}
	if b, _ := os.ReadFile(filepath.Join(dst, "f.txt")); string(b) != "feature\n" {
		t.Fatal(string(b))
	}
	if got := run(t, base, "rev-parse", "--abbrev-ref", "HEAD"); got != "main" {
		t.Fatal(got)
	}
}

func TestSaveRefusesShallow(t *testing.T) {
	r := newRig(t)
	d := repo(t)
	run(t, d, "commit", "--allow-empty", "-qm", "2")
	dst := t.TempDir()
	run(t, dst, "clone", "-q", "--depth=1", "file://"+d, "c")
	if _, _, err := r.g.Save(context.Background(), filepath.Join(dst, "c"), gitws.SaveOptions{Name: "x"}); err == nil {
		t.Fatal("a shallow clone must be rejected")
	}
}

func TestRestoreRefusesEscapingOverlay(t *testing.T) {
	r := newRig(t)
	ctx := context.Background()
	st := gitws.State{Version: 1, Overlay: gitws.Overlay{Entries: []gitws.OverlayEntry{{Path: "../evil", Op: "delete"}}}}
	cp, err := r.api.CreateCheckpoint(ctx, "s", r.g.Branch, "evil", st, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := r.g.Restore(ctx, cp.ID, filepath.Join(t.TempDir(), "r")); err == nil {
		t.Fatal("a path that escapes the working tree must be rejected")
	}
}
