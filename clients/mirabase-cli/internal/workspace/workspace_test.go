package workspace_test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/workspace"
	"github.com/mirabase/mirabase/clients/mirabase-cli/test/fakeserver"
)

type rig struct {
	c      *api.Client
	url    string
	branch string
	state  string
	// instance stands for one state directory on one machine.
	instance string
}

func newRig(t *testing.T) *rig {
	t.Helper()
	return newRigWith(t, fakeserver.New(fakeserver.Options{Key: "k"}))
}

func newRigWith(t *testing.T, h http.Handler) *rig {
	t.Helper()
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	c := api.New(srv.URL, "k")
	b, err := c.CreateBranch(context.Background(), "s", api.CreateBranchRequest{Name: "w"}, "")
	if err != nil {
		t.Fatal(err)
	}
	// t.TempDir() is not used: on macOS its path is too long for a unix socket.
	state, err := os.MkdirTemp("/tmp", "mbw")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(state) })
	return &rig{c: c, url: srv.URL, branch: b.ID, state: state, instance: workspace.NewInstance()}
}

func (r *rig) open(t *testing.T) *workspace.Workspace {
	t.Helper()
	m := &workspace.Meta{ID: "id", Instance: r.instance, Dir: "/x", Space: "s", Branch: r.branch, APIURL: r.url, Mode: "mount"}
	w, err := workspace.Open(workspace.Config{API: r.c, Meta: m, StateDir: r.state, LocalIgnored: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := w.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	return w
}

func (r *rig) puts(t *testing.T) int {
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
	return st.Requests["PUT /v2/spaces/s/files"]
}

func (r *rig) read(t *testing.T, p string) string {
	t.Helper()
	g, err := r.c.GetFile(context.Background(), "s", p, api.GetOptions{Branch: r.branch})
	if err != nil {
		t.Fatal(p, err)
	}
	defer g.Body.Close()
	b, _ := io.ReadAll(g.Body)
	return string(b)
}

func save(t *testing.T, w *workspace.Workspace, p, body string) {
	t.Helper()
	f, err := w.Create(context.Background(), p, 0o644, os.O_CREATE|os.O_WRONLY)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteAt(context.Background(), []byte(body), 0); err != nil {
		t.Fatal(err)
	}
	if err := f.Flush(); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
}

func drain(t *testing.T, w *workspace.Workspace) workspace.DrainResult {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	res := w.Drain(ctx, false)
	if res.Pending != 0 || len(res.Failed) != 0 {
		t.Fatalf("drain: %+v", res)
	}
	return res
}

// An editor saves by writing a temporary file and renaming it over the target; the temporary file must not be uploaded.
func TestAtomicSaveUploadsOnce(t *testing.T) {
	r := newRig(t)
	w := r.open(t)
	defer w.Close()
	save(t, w, "/doc.txt", "v1")
	drain(t, w)
	n := r.puts(t)
	save(t, w, "/.doc.txt.tmp", "v2")
	if err := w.Rename(context.Background(), "/.doc.txt.tmp", "/doc.txt", false); err != nil {
		t.Fatal(err)
	}
	drain(t, w)
	if got := r.puts(t) - n; got != 1 {
		t.Fatalf("one save uploaded %d times", got)
	}
	if got := r.read(t, "/doc.txt"); got != "v2" {
		t.Fatal(got)
	}
	if _, err := r.c.GetFile(context.Background(), "s", "/.doc.txt.tmp", api.GetOptions{Branch: r.branch}); api.StatusOf(err) != 404 {
		t.Fatalf("the temporary file reached the branch: %v", err)
	}
}

// A file created and deleted at once must never reach the server.
func TestCreateThenDeleteNeverUploads(t *testing.T) {
	r := newRig(t)
	w := r.open(t)
	defer w.Close()
	n := r.puts(t)
	save(t, w, "/scratch.txt", "x")
	if err := w.Unlink("/scratch.txt"); err != nil {
		t.Fatal(err)
	}
	drain(t, w)
	if got := r.puts(t) - n; got != 0 {
		t.Fatalf("uploaded %d times", got)
	}
}

// An expired cursor (410) must not stall the workspace: it rereads the whole tree and continues.
func TestExpiredCursorRecovers(t *testing.T) {
	r := newRig(t)
	w := r.open(t)
	save(t, w, "/a.txt", "a")
	drain(t, w)
	w.Close()
	body := strings.NewReader("remote")
	if _, err := r.c.PutFile(context.Background(), "s", r.branch, "/remote.txt", body, 6, api.PutOptions{Idem: "r"}); err != nil {
		t.Fatal(err)
	}
	resp, err := http.Post(r.url+"/__fake/expire", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	w = r.open(t)
	defer w.Close()
	if _, ok := w.Info("/remote.txt"); !ok {
		t.Fatal("the new file was not read after the cursor expired")
	}
	save(t, w, "/b.txt", "b")
	res := drain(t, w)
	if res.FeedError != "" {
		t.Fatalf("the change feed did not recover: %s", res.FeedError)
	}
}

// A rollback writes no per-path events: a mounted workspace relies on the 410 reread and must converge before the next
// open, without waiting for the long poll to wake.
func TestRollbackConvergesBeforeTheNextOpen(t *testing.T) {
	r := newRig(t)
	w := r.open(t)
	defer w.Close()
	ctx := context.Background()
	save(t, w, "/a.txt", "good")
	drain(t, w)
	cp, err := r.c.CreateCheckpoint(ctx, "s", r.branch, "cp", nil, "c")
	if err != nil {
		t.Fatal(err)
	}
	save(t, w, "/extra.txt", "extra")
	drain(t, w)
	if _, err := r.c.Rollback(ctx, "s", r.branch, cp.ID, "r"); err != nil {
		t.Fatal(err)
	}
	w.Revalidate(ctx)
	if _, ok := w.Info("/extra.txt"); ok {
		t.Fatal("a file created after the checkpoint is still visible after the rollback")
	}
	if _, ok := w.Info("/a.txt"); !ok {
		t.Fatal("a file of the checkpoint is missing after the rollback")
	}
	save(t, w, "/b.txt", "b")
	if res := drain(t, w); res.FeedError != "" {
		t.Fatalf("the change feed did not recover: %s", res.FeedError)
	}
}

// The server allows 4 concurrent writes per Space and answers 429 to the fifth.
func TestUploadsStayWithinTheSpaceWriteLimit(t *testing.T) {
	fake := fakeserver.New(fakeserver.Options{Key: "k"})
	var active, peak atomic.Int64
	r := newRigWith(t, http.HandlerFunc(func(rw http.ResponseWriter, q *http.Request) {
		if q.Method == http.MethodPut {
			n := active.Add(1)
			defer active.Add(-1)
			for p := peak.Load(); n > p && !peak.CompareAndSwap(p, n); p = peak.Load() {
			}
			time.Sleep(10 * time.Millisecond)
		}
		fake.ServeHTTP(rw, q)
	}))
	w := r.open(t)
	defer w.Close()
	for i := range 20 {
		save(t, w, fmt.Sprintf("/f%d.txt", i), "x")
	}
	drain(t, w)
	if got := peak.Load(); got > 4 {
		t.Fatalf("%d concurrent writes", got)
	}
}

func TestWriteToMemoryIsReadOnly(t *testing.T) {
	r := newRig(t)
	w := r.open(t)
	defer w.Close()
	if _, err := w.Create(context.Background(), workspace.MemoryPath, 0o644, os.O_WRONLY); err == nil {
		t.Fatal("want EROFS")
	}
	if _, err := w.Open(context.Background(), workspace.MemoryPath, os.O_WRONLY); err == nil {
		t.Fatal("want EROFS")
	}
}

// The same directory name on two machines yields the same ID and both sequences start at 1; the idempotency keys must
// not collide.
func TestSamePathOnTwoMachinesDoesNotCollide(t *testing.T) {
	r := newRig(t)
	w := r.open(t)
	save(t, w, "/race.txt", "from-a")
	drain(t, w)
	w.Close()

	state, err := os.MkdirTemp("/tmp", "mbw")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(state)
	b := *r
	b.state, b.instance = state, workspace.NewInstance()
	w = b.open(t)
	defer w.Close()
	save(t, w, "/race.txt", "from-b")
	drain(t, w)
	if got := r.read(t, "/race.txt"); got != "from-b" {
		t.Fatal(got)
	}
}
