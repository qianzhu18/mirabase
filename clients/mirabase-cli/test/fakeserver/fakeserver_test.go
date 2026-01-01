package fakeserver_test

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/test/fakeserver"
)

// These tests pin the fake server itself: if it drifts from the real API, the CLI's acceptance tests prove nothing.
func setup(t *testing.T) (*api.Client, context.Context) {
	t.Helper()
	srv := httptest.NewServer(fakeserver.New(fakeserver.Options{Key: "k"}))
	t.Cleanup(srv.Close)
	return api.New(srv.URL, "k"), context.Background()
}

func put(t *testing.T, c *api.Client, ctx context.Context, b, p, body string) {
	t.Helper()
	if _, err := c.PutFile(ctx, "s", b, p, strings.NewReader(body), int64(len(body)),
		api.PutOptions{MediaType: "text/plain", Idem: "i-" + b + p + body}); err != nil {
		t.Fatal(err)
	}
}

func read(t *testing.T, c *api.Client, ctx context.Context, b, p string) string {
	t.Helper()
	r, err := c.GetFile(ctx, "s", p, api.GetOptions{Branch: b})
	if err != nil {
		t.Fatalf("read %s: %v", p, err)
	}
	defer r.Body.Close()
	x, _ := io.ReadAll(r.Body)
	return string(x)
}

func branch(t *testing.T, c *api.Client, ctx context.Context, name string) string {
	t.Helper()
	b, err := c.CreateBranch(ctx, "s", api.CreateBranchRequest{Name: name}, "")
	if err != nil {
		t.Fatal(err)
	}
	return b.ID
}

func TestOverlayFallsThroughAndWhitesOut(t *testing.T) {
	c, ctx := setup(t)
	put(t, c, ctx, "", "/a.txt", "main")
	put(t, c, ctx, "", "/b.txt", "main-b")
	b := branch(t, c, ctx, "w")
	put(t, c, ctx, b, "/a.txt", "branch")
	if err := c.TreeOps(ctx, "s", b, []api.TreeOp{{Op: "delete", Path: "/b.txt"}}, ""); err != nil {
		t.Fatal(err)
	}
	if got := read(t, c, ctx, b, "/a.txt"); got != "branch" {
		t.Fatal(got)
	}
	if got := read(t, c, ctx, "", "/a.txt"); got != "main" {
		t.Fatalf("a branch write leaked to main: %s", got)
	}
	if _, err := c.GetFile(ctx, "s", "/b.txt", api.GetOptions{Branch: b}); api.StatusOf(err) != 404 {
		t.Fatalf("allowlist masking did not apply: %v", err)
	}
	if got := read(t, c, ctx, "", "/b.txt"); got != "main-b" {
		t.Fatal(got)
	}
	// A read-through sees main's latest content, not the content at branch creation; main_changed_paths makes that
	// visible.
	put(t, c, ctx, "", "/c.txt", "new")
	if got := read(t, c, ctx, b, "/c.txt"); got != "new" {
		t.Fatal(got)
	}
	g, err := c.GetBranch(ctx, "s", b)
	if err != nil || g.MainChangedPaths != 1 {
		t.Fatalf("main_changed_paths: %+v %v", g, err)
	}
}

func TestMergeConflictLeavesMainUntouched(t *testing.T) {
	c, ctx := setup(t)
	put(t, c, ctx, "", "/a.txt", "v1")
	b := branch(t, c, ctx, "w")
	put(t, c, ctx, b, "/a.txt", "branch")
	put(t, c, ctx, b, "/new.txt", "added")
	put(t, c, ctx, "", "/a.txt", "v2")

	_, err := c.Merge(ctx, "s", b, api.MergeRequest{Message: "m"}, "m1")
	if api.StatusOf(err) != 409 || api.CodeOf(err) != "merge_conflict" {
		t.Fatalf("want 409 merge_conflict: %v", err)
	}
	if _, err := c.GetFile(ctx, "s", "/new.txt", api.GetOptions{}); api.StatusOf(err) != 404 {
		t.Fatal("no path may take effect on a conflict")
	}
	if got := read(t, c, ctx, "", "/a.txt"); got != "v2" {
		t.Fatal(got)
	}
	r, err := c.Merge(ctx, "s", b, api.MergeRequest{Message: "m", OnConflict: "keep_branch"}, "m2")
	if err != nil || len(r.Merged) != 2 {
		t.Fatalf("%+v %v", r, err)
	}
	if got := read(t, c, ctx, "", "/a.txt"); got != "branch" {
		t.Fatal(got)
	}
}

func TestMergeSkipsSymlinkAndKeepsMode(t *testing.T) {
	c, ctx := setup(t)
	b := branch(t, c, ctx, "w")
	if _, err := c.PutFile(ctx, "s", b, "/run.sh", strings.NewReader("#!/bin/sh\n"), 10,
		api.PutOptions{Mode: "755", MediaType: "text/plain", Idem: "x"}); err != nil {
		t.Fatal(err)
	}
	if err := c.TreeOps(ctx, "s", b, []api.TreeOp{{Op: "symlink", Path: "/l", Target: "run.sh"}}, ""); err != nil {
		t.Fatal(err)
	}
	r, err := c.Merge(ctx, "s", b, api.MergeRequest{Message: "m"}, "m")
	if err != nil {
		t.Fatal(err)
	}
	if len(r.Skipped) != 1 || r.Skipped[0] != "/l" || len(r.Merged) != 1 {
		t.Fatalf("%+v", r)
	}
	if len(r.SkippedItems) != 1 || r.SkippedItems[0].Reason != "symlink" || len(r.MergedItems) != 1 ||
		r.MergedItems[0].Op != "create" || r.MergedItems[0].VersionID == "" {
		t.Fatalf("%+v", r)
	}
	n, err := c.StatTree(ctx, "s", "", "/run.sh")
	if err != nil || n.Mode != "755" {
		t.Fatalf("%+v %v", n, err)
	}
}

func TestMergeRequiresIdempotencyKey(t *testing.T) {
	c, ctx := setup(t)
	b := branch(t, c, ctx, "w")
	if _, err := c.Merge(ctx, "s", b, api.MergeRequest{Message: "m"}, ""); api.StatusOf(err) != 400 {
		t.Fatalf("%v", err)
	}
}

func TestCheckpointRollbackIsByteExact(t *testing.T) {
	c, ctx := setup(t)
	put(t, c, ctx, "", "/main.txt", "main")
	b := branch(t, c, ctx, "w")
	put(t, c, ctx, b, "/a.txt", "good")
	cp, err := c.CreateCheckpoint(ctx, "s", b, "cp", nil, "")
	if err != nil {
		t.Fatal(err)
	}
	put(t, c, ctx, b, "/a.txt", "broken")
	put(t, c, ctx, b, "/extra.txt", "extra")
	if err := c.TreeOps(ctx, "s", b, []api.TreeOp{{Op: "delete", Path: "/main.txt"}}, ""); err != nil {
		t.Fatal(err)
	}
	feed, err := c.Changes(ctx, "s", b, "", 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := c.Rollback(ctx, "s", b, cp.ID, "r"); err != nil {
		t.Fatal(err)
	}
	// A rollback writes no per-path events; old cursors get 410 and the caller starts over from the tree.
	if _, err := c.Changes(ctx, "s", b, feed.Cursor, 0); api.CodeOf(err) != "cursor_expired" {
		t.Fatal(err)
	}
	if got := read(t, c, ctx, b, "/a.txt"); got != "good" {
		t.Fatal(got)
	}
	if got := read(t, c, ctx, b, "/main.txt"); got != "main" {
		t.Fatal(got)
	}
	if _, err := c.GetFile(ctx, "s", "/extra.txt", api.GetOptions{Branch: b}); api.StatusOf(err) != 404 {
		t.Fatal(err)
	}
}

func TestBranchFeedHasNoMoveAndCompactsByPath(t *testing.T) {
	c, ctx := setup(t)
	b := branch(t, c, ctx, "w")
	_, cursor, err := c.ListTree(ctx, "s", b)
	if err != nil {
		t.Fatal(err)
	}
	put(t, c, ctx, b, "/a.txt", "one")
	put(t, c, ctx, b, "/a.txt", "two")
	if err := c.TreeOps(ctx, "s", b, []api.TreeOp{{Op: "move", From: "/a.txt", To: "/b.txt"}}, ""); err != nil {
		t.Fatal(err)
	}
	feed, err := c.Changes(ctx, "s", b, cursor, 0)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, ev := range feed.Data {
		got = append(got, ev.Source+" "+ev.Op+" "+ev.Path)
	}
	if want := []string{"branch delete /a.txt", "branch create /b.txt"}; !slices.Equal(got, want) {
		t.Fatalf("%q", got)
	}
}

func TestAbandonedBranchRejectsWrites(t *testing.T) {
	c, ctx := setup(t)
	b := branch(t, c, ctx, "w")
	if err := c.AbandonBranch(ctx, "s", b); err != nil {
		t.Fatal(err)
	}
	_, err := c.PutFile(ctx, "s", b, "/a", strings.NewReader("x"), 1, api.PutOptions{Idem: "i"})
	if api.StatusOf(err) != 409 {
		t.Fatal(err)
	}
}

func TestRangeAndIfRange(t *testing.T) {
	c, ctx := setup(t)
	put(t, c, ctx, "", "/a.txt", "0123456789")
	h, err := c.HeadFile(ctx, "s", "", "/a.txt")
	if err != nil {
		t.Fatal(err)
	}
	r, err := c.GetFile(ctx, "s", "/a.txt", api.GetOptions{From: 2, To: 4, IfRange: h.ETag})
	if err != nil || !r.Partial {
		t.Fatalf("%+v %v", r, err)
	}
	x, _ := io.ReadAll(r.Body)
	r.Body.Close()
	if string(x) != "234" {
		t.Fatal(string(x))
	}
	put(t, c, ctx, "", "/a.txt", "abcdefghij")
	r, err = c.GetFile(ctx, "s", "/a.txt", api.GetOptions{From: 2, To: 4, IfRange: h.ETag})
	if err != nil || r.Partial {
		t.Fatalf("an expired If-Range must return the whole file: %+v %v", r, err)
	}
	r.Body.Close()
}

func TestPresignedPartRefusesKey(t *testing.T) {
	srv := httptest.NewServer(fakeserver.New(fakeserver.Options{Key: "k"}))
	defer srv.Close()
	c := api.New(srv.URL, "k")
	ctx := context.Background()
	up, err := c.CreateUpload(ctx, "s", "", "/big", 1, "text/plain", "x", "", "u")
	if err != nil {
		t.Fatal(err)
	}
	tg, err := c.UploadParts(ctx, up.ID, []int{1})
	if err != nil {
		t.Fatal(err)
	}
	req, _ := http.NewRequest(http.MethodPut, tg.Data[0].URL, strings.NewReader("x"))
	req.Header.Set("Authorization", "Bearer k")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != 400 {
		t.Fatal(resp.Status)
	}
}

// The tree route pages as the real one does (requests/cloud-resource-input.ts): 20 nodes without limit, at most 100,
// and a limit outside 1..100 is a 422, not a silent clamp.
func TestTreePagesLikeTheRealRoute(t *testing.T) {
	c, ctx := setup(t)
	for i := range 45 {
		put(t, c, ctx, "", fmt.Sprintf("/docs/f%02d.md", i), "x")
	}
	get := func(query string) (int, api.TreePage) {
		req, _ := http.NewRequest(http.MethodGet, c.BaseURL+"/v2/spaces/s/tree?"+query, nil)
		req.Header.Set("Authorization", "Bearer k")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var pg api.TreePage
		json.NewDecoder(resp.Body).Decode(&pg)
		return resp.StatusCode, pg
	}
	st, pg := get("path=%2Fdocs")
	if st != 200 || len(pg.Data) != 20 || pg.NextCursor == "" {
		t.Fatalf("default page: status %d, %d nodes, next %q; want 200, 20 and a cursor", st, len(pg.Data), pg.NextCursor)
	}
	if st, pg = get("path=%2Fdocs&limit=100"); st != 200 || len(pg.Data) != 45 || pg.NextCursor != "" {
		t.Fatalf("limit=100: status %d, %d nodes, next %q", st, len(pg.Data), pg.NextCursor)
	}
	for _, bad := range []string{"limit=101", "limit=0", "limit=x", "recursive=yes"} {
		if st, _ = get(bad); st != 422 {
			t.Fatalf("%s: status %d, want 422", bad, st)
		}
	}
	// A file on main carries the fields a client compares with its local copy.
	n := pg.Data[0]
	if n.VersionID == "" || n.ETag != `"`+n.VersionID+`"` || n.Size == nil || *n.Size != 1 || n.ModifiedAt == "" {
		t.Fatalf("main node lacks version fields: %+v", n)
	}
}

// view=text answers JSON with the text, as file-views.ts does; an unknown view is a 422.
func TestFileTextView(t *testing.T) {
	c, ctx := setup(t)
	put(t, c, ctx, "", "/a.md", "hello")
	text, etag, err := c.GetFileText(ctx, "s", "/a.md")
	if err != nil || text != "hello" || etag == "" {
		t.Fatalf("text %q etag %q err %v", text, etag, err)
	}
	req, _ := http.NewRequest(http.MethodGet, c.BaseURL+"/v2/spaces/s/files?path=%2Fa.md&view=nope", nil)
	req.Header.Set("Authorization", "Bearer k")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != 422 {
		t.Fatalf("unknown view: status %d", resp.StatusCode)
	}
}

// view=text in parts, as contracts/read-window.ts cuts it: offset and max_chars count code points, a window that does
// not reach the end stops after its last newline when that is within its last fifth, and content_window says where
// the window sits. Without either parameter there is no content_window.
func TestFileTextWindow(t *testing.T) {
	c, ctx := setup(t)
	body := strings.Repeat("中", 10) + "\n" + strings.Repeat("b", 9) // 20 code points, a newline at index 10
	if _, err := c.PutFile(ctx, "s", "", "/a.md", strings.NewReader(body), int64(len(body)), api.PutOptions{MediaType: "text/markdown", Idem: "w"}); err != nil {
		t.Fatal(err)
	}
	whole, err := c.GetFileTextWindow(ctx, "s", "/a.md", nil, nil)
	if err != nil || whole.Text != body || whole.Window != nil {
		t.Fatalf("whole: %+v %v", whole, err)
	}
	n := func(v int) *int { return &v }
	// 12 code points would end inside the b's; the newline at 10 is within the last fifth, so the window ends after it.
	w, err := c.GetFileTextWindow(ctx, "s", "/a.md", nil, n(12))
	if err != nil || w.Text != strings.Repeat("中", 10)+"\n" || w.Window == nil {
		t.Fatalf("first window: %+v %v", w, err)
	}
	if cw := w.Window; cw.Offset != 0 || cw.ReturnedChars != 11 || cw.TotalChars != 20 || !cw.Truncated || cw.NextOffset != 11 {
		t.Fatalf("content_window: %+v", cw)
	}
	// Only offset: the rest, up to the default 16,000.
	w, err = c.GetFileTextWindow(ctx, "s", "/a.md", n(11), nil)
	if err != nil || w.Text != strings.Repeat("b", 9) || w.Window.Truncated || w.Window.NextOffset != 0 || w.Window.Offset != 11 {
		t.Fatalf("second window: %+v %v", w, err)
	}
	// An offset past the end is brought back to the end.
	if w, err = c.GetFileTextWindow(ctx, "s", "/a.md", n(500), n(5)); err != nil || w.Text != "" || w.Window.Offset != 20 {
		t.Fatalf("past the end: %+v %v", w, err)
	}
	for _, q := range []string{"view=text&offset=2000001", "view=text&offset=-1", "view=text&max_chars=0", "view=text&max_chars=100001", "view=text&max_chars=x", "offset=3", "view=raw&max_chars=3"} {
		req, _ := http.NewRequest(http.MethodGet, c.BaseURL+"/v2/spaces/s/files?path=%2Fa.md&"+q, nil)
		req.Header.Set("Authorization", "Bearer k")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != 422 {
			t.Fatalf("%s: status %d, want 422", q, resp.StatusCode)
		}
	}
}
