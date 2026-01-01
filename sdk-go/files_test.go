package mirabase

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

const writeJSON = `{"entry":{"id":"ent_1","space_id":"spc_1","title":"plan.md","latest_version_id":"ver_2","metadata":{},"file":{"path":"/plan.md","size":2,"media_type":"text/plain","etag":"\"ver_2\""},"knowledge":{"state":"readable"}},"version_id":"ver_2","previous_version_id":"ver_1","version_created":true}`

func TestFilesWriteSendsConditionsAndQuery(t *testing.T) {
	f := newFakeServer(t)
	f.route("PUT", "/v2/spaces/spc_1/files", jsonReply(200, writeJSON, "Mirabase-Tokens-Charged", "1"))
	c, _ := newTestClient(t, f, WithSpace("spc_1"))
	at := time.Date(2026, 11, 20, 9, 30, 0, 0, time.FixedZone("CST", 8*3600))
	res, err := c.Files.Write(context.Background(), "/notes/plan.md", []byte("hi"), &FileWriteParams{
		IfMatch: `"ver_1"`, WaitSeconds: 3, SessionID: "chat-1", OccurredAt: &at,
		Metadata: Metadata{"status": "final"}, MemoryExclude: Bool(true), ContentType: "text/markdown",
	})
	if err != nil {
		t.Fatal(err)
	}
	if res.VersionID != "ver_2" || res.Entry.File.Path != "/plan.md" || res.Meta.Tokens.Charged != 1 {
		t.Fatalf("%+v", res)
	}
	req := f.requests[0]
	q := req.Query
	if q["path"][0] != "/notes/plan.md" || q["session_id"][0] != "chat-1" || q["occurred_at"][0] != "2026-11-20T01:30:00Z" ||
		q["metadata"][0] != `{"status":"final"}` || q["memory_exclude"][0] != "true" {
		t.Fatalf("query %v", q)
	}
	h := req.Header
	if h.Get("If-Match") != `"ver_1"` || h.Get("Prefer") != "wait=3" || h.Get("Content-Type") != "text/markdown" || string(req.Body) != "hi" {
		t.Fatalf("headers %v body %q", h, req.Body)
	}
	if _, err := c.Files.WriteString(context.Background(), "/b.md", "x", &FileWriteParams{CreateOnly: true}); err != nil {
		t.Fatal(err)
	}
	second := f.requests[1]
	if second.Header.Get("If-None-Match") != "*" || second.Header.Get("Content-Type") != "text/plain" {
		t.Fatalf("create-only %v", second.Header)
	}
}

func TestFilesPreconditionFailed(t *testing.T) {
	f := newFakeServer(t)
	f.route("PUT", "/v2/spaces/spc_1/files", apiError(412, CodePreconditionFailed, `,"current_version_id":"ver_9"`))
	c, sleeps := newTestClient(t, f, WithSpace("spc_1"))
	_, err := c.Files.WriteString(context.Background(), "/a.md", "x", &FileWriteParams{IfMatch: `"ver_1"`})
	var apiErr *Error
	if !errors.As(err, &apiErr) || !errors.Is(err, ErrConflict) || apiErr.CurrentVersionID != "ver_9" || len(*sleeps) != 0 {
		t.Fatalf("%v", err)
	}
}

func TestFilesReadStatAndConditionalRead(t *testing.T) {
	f := newFakeServer(t)
	stat := []string{"ETag", `"ver_2"`, "Mirabase-Entry-Id", "ent_1", "Mirabase-Version-Id", "ver_2", "Mirabase-Knowledge-State", "indexed", "Content-Type", "text/plain"}
	f.queue("GET", "/v2/spaces/spc_1/files", func(w http.ResponseWriter, r *recorded) {
		for i := 0; i < len(stat); i += 2 {
			w.Header().Set(stat[i], stat[i+1])
		}
		_, _ = w.Write([]byte("hello"))
	})
	f.queue("GET", "/v2/spaces/spc_1/files", func(w http.ResponseWriter, r *recorded) {
		w.WriteHeader(http.StatusNotModified)
	})
	f.queue("GET", "/v2/spaces/spc_1/files", jsonReply(200, `{"entry_id":"ent_1","version_id":"ver_2","view":"text","text":"extracted"}`))
	f.route("HEAD", "/v2/spaces/spc_1/files", func(w http.ResponseWriter, r *recorded) {
		for i := 0; i < len(stat); i += 2 {
			w.Header().Set(stat[i], stat[i+1])
		}
		w.Header().Set("Content-Length", "5")
	})
	c, _ := newTestClient(t, f, WithSpace("spc_1"))
	ctx := context.Background()
	content, err := c.Files.Read(ctx, "/a.md", &FileReadParams{Version: "ver_2"})
	if err != nil || content.Text() != "hello" || content.Stat.ETag != `"ver_2"` || content.Stat.KnowledgeState != "indexed" || content.Stat.EntryID != "ent_1" {
		t.Fatalf("%v %+v", err, content)
	}
	if f.requests[0].Query["version"][0] != "ver_2" {
		t.Fatal("version not sent")
	}
	unchanged, err := c.Files.ReadIfChanged(ctx, "/a.md", `"ver_2"`, nil)
	if err != nil || unchanged != nil || f.requests[1].Header.Get("If-None-Match") != `"ver_2"` {
		t.Fatalf("%v %v", err, unchanged)
	}
	text, err := c.Files.ReadText(ctx, "/a.pdf", nil)
	if err != nil || text != "extracted" || f.requests[2].Query["view"][0] != "text" {
		t.Fatalf("%v %q", err, text)
	}
	st, err := c.Files.Stat(ctx, "/a.md", nil)
	if err != nil || st.Size != 5 || st.VersionID != "ver_2" {
		t.Fatalf("%v %+v", err, st)
	}
}

func TestFilesDeleteAndTree(t *testing.T) {
	f := newFakeServer(t)
	f.route("DELETE", "/v2/spaces/spc_1/files", jsonReply(200, `{"entry_id":"ent_1","deleted":true}`))
	f.route("GET", "/v2/spaces/spc_1/tree", jsonReply(200, `{"data":[{"path":"/notes","name":"notes","kind":"dir","updated_at":"2026-11-01T00:00:00Z"}],"changes_cursor":"chg_1"}`))
	c, sleeps := newTestClient(t, f, WithSpace("spc_1"))
	ctx := context.Background()
	del, err := c.Files.Delete(ctx, "/a.md", &FileDeleteParams{IfMatch: `"v"`})
	if err != nil || !del.Deleted || f.requests[0].Header.Get("If-Match") != `"v"` {
		t.Fatal(err)
	}
	nodes, err := c.Tree.List("/", &TreeListParams{Recursive: true}).Collect(ctx)
	if err != nil || len(nodes) != 1 || nodes[0].Kind != "dir" {
		t.Fatal(err)
	}
	q := f.requests[1].Query
	if q["recursive"][0] != "true" || q["path"][0] != "/" {
		t.Fatalf("%v", q)
	}
	f.route("DELETE", "/v2/spaces/spc_1/files", apiError(503, "unavailable", ""))
	if _, err := c.Files.Delete(ctx, "/b.md", nil); !errors.Is(err, ErrServer) || len(*sleeps) != 0 {
		t.Fatalf("a DELETE without Idempotency-Key was retried: %v %v", err, *sleeps)
	}
}

func TestEntriesList(t *testing.T) {
	f := newFakeServer(t)
	f.route("GET", "/v2/entries", jsonReply(200, `{"data":[{"id":"ent_1","space_id":"s","title":"t","latest_version_id":"v","metadata":{"status":"final"},"file":null,"knowledge":{"state":"indexed"}}]}`))
	f.route("GET", "/v2/entries/ent_1", jsonReply(200, `{"id":"ent_1","space_id":"s","title":"t","latest_version_id":"v","metadata":{},"file":null,"knowledge":{"state":"indexed"}}`))
	c, _ := newTestClient(t, f)
	entries, err := c.Entries.List(&EntryListParams{Metadata: Metadata{"status": "final"}, Trashed: true, Space: "s"}).Collect(context.Background())
	if err != nil || len(entries) != 1 || entries[0].Metadata["status"] != "final" {
		t.Fatal(err)
	}
	q := f.requests[0].Query
	if q["metadata"][0] != `{"status":"final"}` || q["trashed"][0] != "true" || q["space_id"][0] != "s" {
		t.Fatalf("%v", q)
	}
	if e, err := c.Entries.Get(context.Background(), "ent_1"); err != nil || e.Knowledge.State != "indexed" {
		t.Fatal(err)
	}
}

func TestUploadSendsPartsWithoutTheKey(t *testing.T) {
	f := newFakeServer(t)
	content := []byte("abcdefghij") // part_size 4: parts abcd, efgh, ij
	var mu sync.Mutex
	parts := map[int]string{}
	f.route("POST", "/v2/spaces/spc_1/uploads", jsonReply(201, `{"id":"upl_1","path":"/big.bin","part_size":4,"expires_at":"2026-11-22T00:00:00Z"}`))
	f.route("POST", "/v2/uploads/upl_1/parts", func(w http.ResponseWriter, r *recorded) {
		var body struct {
			PartNumbers []int `json:"part_numbers"`
		}
		_ = json.Unmarshal(r.Body, &body)
		var targets []string
		for _, n := range body.PartNumbers {
			targets = append(targets, `{"part_number":`+strconv.Itoa(n)+`,"url":"`+f.URL+`/store/part`+strconv.Itoa(n)+`?X-Sig=abc"}`)
		}
		jsonReply(200, `{"data":[`+strings.Join(targets, ",")+`],"received":[],"expires_at":"2026-11-22T00:00:00Z","required_headers":{"content-type":"application/octet-stream"}}`)(w, r)
	})
	for n := 1; n <= 3; n++ {
		f.route("PUT", "/store/part"+strconv.Itoa(n), func(w http.ResponseWriter, r *recorded) {
			mu.Lock()
			parts[n] = string(r.Body)
			mu.Unlock()
			w.Header().Set("ETag", `"e`+strconv.Itoa(n)+`"`)
		})
	}
	f.queue("PUT", "/store/part2", apiError(500, "store_busy", ""))
	f.route("POST", "/v2/uploads/upl_1/complete", jsonReply(200, writeJSON))
	c, _ := newTestClient(t, f, WithSpace("spc_1"))
	res, err := c.Files.Upload(context.Background(), "/big.bin", bytes.NewReader(content), int64(len(content)), &FileWriteParams{SessionID: "s1"})
	if err != nil || res.VersionID != "ver_2" {
		t.Fatal(err)
	}
	if parts[1] != "abcd" || parts[2] != "efgh" || parts[3] != "ij" {
		t.Fatalf("parts %v", parts)
	}
	for n := 1; n <= 3; n++ {
		for _, r := range f.to("PUT", "/store/part"+strconv.Itoa(n)) {
			if r.Header.Get("Authorization") != "" || r.Header.Get("Content-Type") != "application/octet-stream" {
				t.Fatalf("part %d headers %v", n, r.Header)
			}
		}
	}
	create := f.to("POST", "/v2/spaces/spc_1/uploads")[0]
	sum := sha256.Sum256(content)
	want := `{"checksum_sha256":"` + base64.StdEncoding.EncodeToString(sum[:]) + `","media_type":"application/octet-stream","path":"/big.bin","size":10}`
	if string(create.Body) != want {
		t.Fatalf("create body %s", create.Body)
	}
	complete := f.to("POST", "/v2/uploads/upl_1/complete")[0]
	if string(complete.Body) != `{"parts":[{"part_number":1,"etag":"\"e1\""},{"part_number":2,"etag":"\"e2\""},{"part_number":3,"etag":"\"e3\""}],"session_id":"s1"}` {
		t.Fatalf("complete body %s", complete.Body)
	}
}

func TestUploadFailureAbortsTheSession(t *testing.T) {
	f := newFakeServer(t)
	f.route("POST", "/v2/spaces/spc_1/uploads", jsonReply(201, `{"id":"upl_2","path":"/x","part_size":4,"expires_at":"2026-11-22T00:00:00Z"}`))
	f.route("POST", "/v2/uploads/upl_2/parts", jsonReply(200, `{"data":[{"part_number":1,"url":"`+f.URL+`/store/bad"}],"received":[],"expires_at":"2026-11-22T00:00:00Z","required_headers":{"content-type":"application/octet-stream"}}`))
	f.route("PUT", "/store/bad", apiError(400, "bad_part", ""))
	f.route("POST", "/v2/uploads/upl_2/abort", func(w http.ResponseWriter, _ *recorded) { w.WriteHeader(204) })
	c, _ := newTestClient(t, f, WithSpace("spc_1"))
	_, err := c.Files.Upload(context.Background(), "/x", bytes.NewReader([]byte("abc")), 3, nil)
	if err == nil || len(f.to("POST", "/v2/uploads/upl_2/abort")) != 1 {
		t.Fatalf("%v", err)
	}
}
