package syncer_test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/syncer"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/workspace"
	"github.com/mirabase/mirabase/clients/mirabase-cli/test/fakeserver"
)

type rig struct {
	c      *api.Client
	url    string
	branch string
	dir    string
	state  string
}

func newRig(t *testing.T) *rig {
	t.Helper()
	srv := httptest.NewServer(fakeserver.New(fakeserver.Options{Key: "k"}))
	t.Cleanup(srv.Close)
	c := api.New(srv.URL, "k")
	b, err := c.CreateBranch(context.Background(), "s", api.CreateBranchRequest{Name: "w"}, "")
	if err != nil {
		t.Fatal(err)
	}
	// Not t.TempDir(): on macOS its path is too long for the control socket.
	state, err := os.MkdirTemp("/tmp", "mbs")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(state) })
	return &rig{c: c, url: srv.URL, branch: b.ID, dir: t.TempDir(), state: state}
}

// start opens the workspace and a syncer over r.dir, as mirabase sync does.
func (r *rig) start(t *testing.T) (*workspace.Workspace, *syncer.Syncer) {
	t.Helper()
	m := &workspace.Meta{ID: "id", Instance: "inst", Dir: r.dir, Space: "s", Branch: r.branch, APIURL: r.url, Mode: "sync"}
	w, err := workspace.Open(workspace.Config{API: r.c, Meta: m, StateDir: r.state, RevalidateTTL: time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	s := syncer.New(w, r.dir, r.state)
	if err := w.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	if err := s.Cycle(context.Background()); err != nil {
		t.Fatal(err)
	}
	return w, s
}

func (r *rig) drain(t *testing.T, w *workspace.Workspace) workspace.DrainResult {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	res := w.Drain(ctx, false)
	if res.Pending > 0 || len(res.Failed) > 0 {
		t.Fatalf("drain: %+v", res)
	}
	return res
}

func (r *rig) remote(t *testing.T, p string) (string, bool) {
	t.Helper()
	g, err := r.c.GetFile(context.Background(), "s", p, api.GetOptions{Branch: r.branch})
	if api.StatusOf(err) == http.StatusNotFound {
		return "", false
	}
	if err != nil {
		t.Fatal(p, err)
	}
	defer g.Body.Close()
	b, _ := io.ReadAll(g.Body)
	return string(b), true
}

func (r *rig) putRemote(t *testing.T, p, body string) {
	t.Helper()
	if _, err := r.c.PutFile(context.Background(), "s", r.branch, p, strings.NewReader(body), int64(len(body)), api.PutOptions{}); err != nil {
		t.Fatal(err)
	}
}

func write(t *testing.T, p, body string) {
	t.Helper()
	os.MkdirAll(filepath.Dir(p), 0o755)
	if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	// The scan skips a file whose size and mtime match the manifest; a distinct mtime makes the edit visible.
	at := time.Now().Add(-5 * time.Second)
	os.Chtimes(p, at, at)
}

func read(t *testing.T, p string) string {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func conflictCopies(t *testing.T, dir string) []string {
	t.Helper()
	var out []string
	filepath.WalkDir(dir, func(p string, d os.DirEntry, err error) error {
		if err == nil && strings.Contains(d.Name(), "(conflict ") {
			rel, _ := filepath.Rel(dir, p)
			out = append(out, "/"+filepath.ToSlash(rel))
		}
		return nil
	})
	sort.Strings(out)
	return out
}

// A file changed both here and on the server while sync was not running keeps both versions: the server's at the
// path, the local one in a conflict copy that is uploaded too, and drain reports the conflict.
func TestBothSidesChangedKeepsBoth(t *testing.T) {
	r := newRig(t)
	write(t, filepath.Join(r.dir, "notes", "plan.md"), "base\n")
	w, _ := r.start(t)
	r.drain(t, w)
	w.Close()

	write(t, filepath.Join(r.dir, "notes", "plan.md"), "local edit\n")
	r.putRemote(t, "/notes/plan.md", "remote edit\n")

	w, _ = r.start(t)
	defer w.Close()
	res := r.drain(t, w)

	if got := read(t, filepath.Join(r.dir, "notes", "plan.md")); got != "remote edit\n" {
		t.Fatalf("local plan.md = %q, want the server's version", got)
	}
	if got, _ := r.remote(t, "/notes/plan.md"); got != "remote edit\n" {
		t.Fatalf("server plan.md = %q, the remote edit was overwritten", got)
	}
	copies := conflictCopies(t, r.dir)
	if len(copies) != 1 || !strings.HasPrefix(copies[0], "/notes/plan (conflict ") || !strings.HasSuffix(copies[0], ").md") {
		t.Fatalf("conflict copies = %v", copies)
	}
	if got := read(t, filepath.Join(r.dir, filepath.FromSlash(copies[0]))); got != "local edit\n" {
		t.Fatalf("conflict copy = %q, want the local edit", got)
	}
	if got, ok := r.remote(t, copies[0]); !ok || got != "local edit\n" {
		t.Fatalf("conflict copy on the server = %q, %v", got, ok)
	}
	if len(res.Conflicts) != 1 || res.Conflicts[0].Path != "/notes/plan.md" || res.Conflicts[0].Copy != copies[0] {
		t.Fatalf("drain conflicts = %+v", res.Conflicts)
	}
}

// A local-only edit is uploaded as before, with no conflict.
func TestLocalOnlyChangeUploads(t *testing.T) {
	r := newRig(t)
	write(t, filepath.Join(r.dir, "a.txt"), "one\n")
	w, s := r.start(t)
	defer w.Close()
	r.drain(t, w)
	write(t, filepath.Join(r.dir, "a.txt"), "two\n")
	if err := s.Cycle(context.Background()); err != nil {
		t.Fatal(err)
	}
	res := r.drain(t, w)
	if got, _ := r.remote(t, "/a.txt"); got != "two\n" {
		t.Fatalf("server a.txt = %q", got)
	}
	if len(res.Conflicts) != 0 || len(conflictCopies(t, r.dir)) != 0 {
		t.Fatalf("unexpected conflict: %+v", res.Conflicts)
	}
}

// A file deleted here but changed on the server comes back with the server's version instead of being deleted there.
func TestDeletedHereChangedThereRestores(t *testing.T) {
	r := newRig(t)
	write(t, filepath.Join(r.dir, "a.txt"), "one\n")
	w, _ := r.start(t)
	r.drain(t, w)
	w.Close()
	os.Remove(filepath.Join(r.dir, "a.txt"))
	r.putRemote(t, "/a.txt", "changed there\n")
	w, _ = r.start(t)
	defer w.Close()
	r.drain(t, w)
	if got, ok := r.remote(t, "/a.txt"); !ok || got != "changed there\n" {
		t.Fatalf("server a.txt = %q, %v", got, ok)
	}
	if got := read(t, filepath.Join(r.dir, "a.txt")); got != "changed there\n" {
		t.Fatalf("local a.txt = %q", got)
	}
}

// Likely secrets stay local unless .mirabaseignore opts them in.
func TestSecretsStayLocal(t *testing.T) {
	r := newRig(t)
	write(t, filepath.Join(r.dir, ".env"), "TOKEN=1\n")
	write(t, filepath.Join(r.dir, ".env.example"), "TOKEN=\n")
	write(t, filepath.Join(r.dir, "certs", "tls.pem"), "pem\n")
	w, s := r.start(t)
	defer w.Close()
	r.drain(t, w)
	if _, ok := r.remote(t, "/.env"); ok {
		t.Fatal(".env was uploaded")
	}
	if _, ok := r.remote(t, "/certs/tls.pem"); ok {
		t.Fatal("tls.pem was uploaded")
	}
	if _, ok := r.remote(t, "/.env.example"); !ok {
		t.Fatal(".env.example was not uploaded")
	}
	write(t, filepath.Join(r.dir, ".mirabaseignore"), "!.env\n")
	if err := s.Cycle(context.Background()); err != nil {
		t.Fatal(err)
	}
	r.drain(t, w)
	if _, ok := r.remote(t, "/.env"); !ok {
		t.Fatal(".env was not uploaded after !.env")
	}
}

func (r *rig) requests(t *testing.T) map[string]int {
	t.Helper()
	resp, err := http.Get(r.url + "/__fake/stats")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var st struct {
		Requests map[string]int `json:"requests"`
	}
	json.NewDecoder(resp.Body).Decode(&st)
	return st.Requests
}

// 500 new small files go up in batches of up to 50, not one request each, and a second sync sends no writes. How full
// each batch is depends on how fast the scan adds writes (a loaded machine sends more, smaller batches), so the bound
// is loose; the point is about a tenth of the ~1000 requests that one put and one feed poll per file took.
func TestManySmallFilesAreBatched(t *testing.T) {
	r := newRig(t)
	for i := range 500 {
		write(t, filepath.Join(r.dir, fmt.Sprintf("d%d", i%10), fmt.Sprintf("f%d.txt", i)), fmt.Sprintf("file %d\n", i))
	}
	write(t, filepath.Join(r.dir, "bin", "blob.bin"), "\x00\x01binary")
	w, _ := r.start(t)
	r.drain(t, w)
	w.Close()
	got := r.requests(t)
	batches, puts, total := got["POST /v2/spaces/s/files/batch"], got["PUT /v2/spaces/s/files"], 0
	for _, n := range got {
		total += n
	}
	if batches < 10 || batches > 30 || puts > 10 || total > 100 {
		t.Fatalf("requests for 501 files: %d batches, %d single puts, %d in all: %v", batches, puts, total, got)
	}
	for _, p := range []string{"/d3/f3.txt", "/d9/f499.txt"} {
		if _, ok := r.remote(t, p); !ok {
			t.Fatalf("%s not uploaded", p)
		}
	}
	if got, _ := r.remote(t, "/bin/blob.bin"); got != "\x00\x01binary" {
		t.Fatalf("binary file = %q", got)
	}
	w, _ = r.start(t)
	defer w.Close()
	r.drain(t, w)
	again := r.requests(t)
	if again["POST /v2/spaces/s/files/batch"] != batches || again["PUT /v2/spaces/s/files"] != puts {
		t.Fatalf("second sync wrote again: %v", again)
	}
}
