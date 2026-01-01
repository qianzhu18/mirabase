package fakeserver

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

func (s *Server) branchView(sp *space, b *branch) map[string]any {
	changed := map[string]bool{}
	for _, ev := range sp.events {
		if ev.Branch == "" && ev.Seq > b.baseSeq {
			changed[ev.Key] = true
		}
	}
	m := map[string]any{
		"id": b.id, "space_id": sp.id, "name": b.name, "base_change_seq": b.baseSeq, "state": b.state,
		"expires_at": b.expires.Format(time.RFC3339Nano), "updated_at": b.updated.Format(time.RFC3339Nano),
		"main_changed_paths": len(changed),
	}
	if b.parent != "" {
		m["parent_branch_id"] = b.parent
	}
	return m
}

func copyNodes(in map[string]*bnode) map[string]*bnode {
	out := make(map[string]*bnode, len(in))
	for k, v := range in {
		c := *v
		out[k] = &c
	}
	return out
}

func (s *Server) createBranch(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	var in struct {
		Name         string `json:"name"`
		From         string `json:"from"`
		CheckpointID string `json:"checkpoint_id"`
		TTLDays      int    `json:"ttl_days"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.Name == "" {
		fail(w, 422, "invalid_request", "name is required", map[string]any{"field": "name"})
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	sp := s.spaceLocked(r.PathValue("s"))
	input := r.URL.String() + sum(raw)
	ik, done := s.idemBegin(w, r, input)
	if done {
		return
	}
	active := 0
	for _, c := range sp.branches {
		if c.state == "active" {
			active++
			if c.name == in.Name {
				fail(w, 409, "branch_name_taken", "name is in use", nil)
				return
			}
		}
	}
	if active >= 100 {
		fail(w, 409, "branch_limit_exceeded", "too many active branches", nil)
		return
	}
	ttl := in.TTLDays
	if ttl <= 0 {
		ttl = 30
	}
	now := time.Now().UTC()
	b := &branch{id: s.nextID("br"), name: in.Name, state: "active", baseSeq: s.seq, updated: now,
		expires: now.AddDate(0, 0, ttl), nodes: map[string]*bnode{}, objects: map[string]bool{}}
	if in.From != "" {
		src, ok := s.branchOf(w, sp, in.From, false)
		if !ok {
			return
		}
		// Branching from a branch copies its nodes; no parent chain is kept.
		b.nodes, b.parent, b.baseSeq = copyNodes(src.nodes), src.id, src.baseSeq
	}
	if in.CheckpointID != "" {
		cp, owner := findCheckpoint(sp, in.CheckpointID)
		if cp == nil {
			fail(w, 404, "checkpoint_not_found", "no such checkpoint", nil)
			return
		}
		b.nodes, b.parent, b.baseSeq = copyNodes(cp.nodes), owner.id, owner.baseSeq
	}
	sp.branches[b.id] = b
	out := s.branchView(sp, b)
	s.idemEnd(ik, 201, out, "", input)
	writeJSON(w, 201, out)
}

func findCheckpoint(sp *space, id string) (*checkpoint, *branch) {
	for _, b := range sp.branches {
		for _, c := range b.cps {
			if c.id == id {
				return c, b
			}
		}
	}
	return nil, nil
}

func (s *Server) listBranches(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sp := s.spaceLocked(r.PathValue("s"))
	data := make([]map[string]any, 0, len(sp.branches))
	ids := make([]string, 0, len(sp.branches))
	for id := range sp.branches {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		data = append(data, s.branchView(sp, sp.branches[id]))
	}
	writeJSON(w, 200, map[string]any{"data": data})
}

func (s *Server) getBranch(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sp := s.spaceLocked(r.PathValue("s"))
	if b, ok := s.branchOf(w, sp, r.PathValue("b"), false); ok {
		writeJSON(w, 200, s.branchView(sp, b))
	}
}

func (s *Server) patchBranch(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Name    string `json:"name"`
		TTLDays int    `json:"ttl_days"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil {
		fail(w, 422, "invalid_request", "bad body", nil)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	sp := s.spaceLocked(r.PathValue("s"))
	b, ok := s.branchOf(w, sp, r.PathValue("b"), true)
	if !ok {
		return
	}
	if in.Name != "" {
		b.name = in.Name
	}
	if in.TTLDays > 0 {
		b.expires = time.Now().UTC().AddDate(0, 0, in.TTLDays)
	}
	writeJSON(w, 200, s.branchView(sp, b))
}

func (s *Server) abandonBranch(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sp := s.spaceLocked(r.PathValue("s"))
	b, ok := s.branchOf(w, sp, r.PathValue("b"), true)
	if !ok {
		return
	}
	b.state = "abandoned"
	writeJSON(w, 200, s.branchView(sp, b))
}

func cpView(b *branch, c *checkpoint) map[string]any {
	m := map[string]any{"id": c.id, "branch_id": b.id, "name": c.name, "created_at": c.created.Format(time.RFC3339Nano)}
	if len(c.git) > 0 {
		m["git"] = json.RawMessage(c.git)
	}
	return m
}

func (s *Server) createCheckpoint(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	var in struct {
		Name string          `json:"name"`
		Git  json.RawMessage `json:"git"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.Name == "" {
		fail(w, 422, "invalid_request", "name is required", map[string]any{"field": "name"})
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	sp := s.spaceLocked(r.PathValue("s"))
	b, ok := s.branchOf(w, sp, r.PathValue("b"), true)
	if !ok {
		return
	}
	input := r.URL.String() + sum(raw)
	ik, done := s.idemBegin(w, r, input)
	if done {
		return
	}
	// A checkpoint stores only the branch's own changes; paths read through to main are not included.
	c := &checkpoint{id: s.nextID("cp"), name: in.Name, git: in.Git, created: time.Now().UTC(), nodes: copyNodes(b.nodes)}
	b.cps = append(b.cps, c)
	out := cpView(b, c)
	s.idemEnd(ik, 201, out, "", input)
	writeJSON(w, 201, out)
}

func (s *Server) listCheckpoints(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sp := s.spaceLocked(r.PathValue("s"))
	b, ok := s.branchOf(w, sp, r.PathValue("b"), false)
	if !ok {
		return
	}
	data := make([]map[string]any, 0, len(b.cps))
	for i := len(b.cps) - 1; i >= 0; i-- {
		data = append(data, cpView(b, b.cps[i]))
	}
	writeJSON(w, 200, map[string]any{"data": data})
}

func sameNode(a, c *bnode) bool {
	return a.Op == c.Op && a.Kind == c.Kind && a.SHA == c.SHA && a.Mode == c.Mode && a.Target == c.Target
}

func (s *Server) rollback(w http.ResponseWriter, r *http.Request) {
	var in struct {
		CheckpointID string `json:"checkpoint_id"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil || in.CheckpointID == "" {
		fail(w, 422, "invalid_request", "checkpoint_id is required", map[string]any{"field": "checkpoint_id"})
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	sp := s.spaceLocked(r.PathValue("s"))
	b, ok := s.branchOf(w, sp, r.PathValue("b"), true)
	if !ok {
		return
	}
	var cp *checkpoint
	for _, c := range b.cps {
		if c.id == in.CheckpointID || c.name == in.CheckpointID {
			cp = c
		}
	}
	if cp == nil {
		fail(w, 404, "checkpoint_not_found", "no such checkpoint", nil)
		return
	}
	b.nodes = copyNodes(cp.nodes)
	b.updated = time.Now().UTC()
	// As on the real server: no per-path events, the branch's compacted log is cleared, and older cursors get 410.
	s.seq++
	b.resetSeq = s.seq
	sp.events = slices.DeleteFunc(sp.events, func(e *event) bool { return e.Branch == b.id })
	close(s.changed)
	s.changed = make(chan struct{})
	writeJSON(w, 200, s.branchView(sp, b))
}

func isText(b []byte) bool { return utf8.Valid(b) && !bytes.ContainsRune(b, 0) }

// unified returns a unified diff of a text change: common leading and trailing lines are trimmed, leaving one hunk.
func unified(path string, a, c []byte) string {
	al, cl := strings.SplitAfter(string(a), "\n"), strings.SplitAfter(string(c), "\n")
	if len(a) == 0 {
		al = nil
	}
	if len(c) == 0 {
		cl = nil
	}
	head := 0
	for head < len(al) && head < len(cl) && al[head] == cl[head] {
		head++
	}
	tail := 0
	for tail < len(al)-head && tail < len(cl)-head && al[len(al)-1-tail] == cl[len(cl)-1-tail] {
		tail++
	}
	var o strings.Builder
	fmt.Fprintf(&o, "--- a%s\n+++ b%s\n@@ -%d,%d +%d,%d @@\n", path, path, head+1, len(al)-head-tail, head+1, len(cl)-head-tail)
	for _, l := range al[head : len(al)-tail] {
		o.WriteString("-" + strings.TrimSuffix(l, "\n") + "\n")
	}
	for _, l := range cl[head : len(cl)-tail] {
		o.WriteString("+" + strings.TrimSuffix(l, "\n") + "\n")
	}
	return o.String()
}

func (s *Server) diff(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sp := s.spaceLocked(r.PathValue("s"))
	b, ok := s.branchOf(w, sp, r.PathValue("b"), false)
	if !ok {
		return
	}
	root := ""
	if p := r.URL.Query().Get("path"); p != "" {
		root = keyOf(p)
	}
	keys := make([]string, 0, len(b.nodes))
	for k := range b.nodes {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	data := []map[string]any{}
	for _, k := range keys {
		n := b.nodes[k]
		if n.Kind == "dir" || (root != "" && !withinKey(k, root)) {
			continue
		}
		var base []byte
		m := sp.files[k]
		onMain := m != nil && !m.deleted
		if onMain {
			base = s.blobs[m.latest().sha]
		}
		e := map[string]any{"path": n.Path}
		switch {
		case n.Op == "delete" && !onMain:
			continue
		case n.Op == "delete":
			e["change"] = "deleted"
		case onMain:
			e["change"] = "modified"
		default:
			e["change"] = "added"
		}
		if n.Kind == "file" {
			var next []byte
			if n.Op == "put" {
				next = s.blobs[n.SHA]
			}
			if isText(base) && isText(next) {
				e["unified_diff"] = unified(n.Path, base, next)
			}
		}
		data = append(data, e)
	}
	writeJSON(w, 200, map[string]any{"data": data})
}

func (s *Server) merge(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	var in struct {
		Message    string   `json:"message"`
		Paths      []string `json:"paths"`
		OnConflict string   `json:"on_conflict"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || in.Message == "" {
		fail(w, 422, "invalid_request", "message is required", map[string]any{"field": "message"})
		return
	}
	if r.Header.Get("Idempotency-Key") == "" {
		fail(w, 400, "idempotency_key_required", "merge needs Idempotency-Key", nil)
		return
	}
	if in.OnConflict == "" {
		in.OnConflict = "abort"
	}
	if in.OnConflict != "abort" && in.OnConflict != "keep_main" && in.OnConflict != "keep_branch" {
		fail(w, 422, "invalid_request", "bad on_conflict", map[string]any{"field": "on_conflict"})
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	sp := s.spaceLocked(r.PathValue("s"))
	input := r.URL.String() + sum(raw)
	ik, done := s.idemBegin(w, r, input)
	if done {
		return
	}
	b, ok := s.branchOf(w, sp, r.PathValue("b"), true)
	if !ok {
		return
	}
	wanted := func(k string) bool {
		if len(in.Paths) == 0 {
			return true
		}
		for _, p := range in.Paths {
			if withinKey(k, keyOf(p)) {
				return true
			}
		}
		return false
	}
	var keys []string
	for k, n := range b.nodes {
		if n.Kind != "dir" && wanted(k) {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	if len(keys) > 1000 {
		fail(w, 409, "merge_too_large", "over the synchronous limit", nil)
		return
	}
	var conflicts []map[string]any
	skip := map[string]string{}
	for _, k := range keys {
		n := b.nodes[k]
		if n.Kind == "symlink" {
			skip[k] = "symlink"
			continue
		}
		cur := ""
		if m := sp.files[k]; m != nil && !m.deleted {
			cur = m.latest().id
		}
		if cur == n.BaseVersion {
			continue
		}
		switch in.OnConflict {
		case "keep_main":
			skip[k] = "kept_main"
		case "abort":
			conflicts = append(conflicts, map[string]any{"path": n.Path, "base_version_id": n.BaseVersion,
				"main_version_id": cur, "branch_version_id": unq(n.ETag)})
		}
	}
	if len(conflicts) > 0 {
		fail(w, 409, "merge_conflict", "main moved on these paths", map[string]any{"conflicts": conflicts})
		return
	}
	merged := []string{}
	skipped := []string{}
	mergedItems := []map[string]any{}
	skippedItems := []map[string]any{}
	for _, k := range keys {
		n := b.nodes[k]
		if why := skip[k]; why != "" {
			skipped = append(skipped, n.Path)
			skippedItems = append(skippedItems, map[string]any{"path": n.Path, "reason": why})
			continue
		}
		m := sp.files[k]
		if n.Op == "delete" {
			merged = append(merged, n.Path)
			mergedItems = append(mergedItems, map[string]any{"path": n.Path, "op": "delete"})
			if m != nil && !m.deleted {
				s.deleteOneLocked(sp, nil, n.Path)
			}
			continue
		}
		if m != nil && !m.deleted && m.latest().sha == n.SHA && m.latest().media == n.Media && m.latest().mode == n.Mode {
			skipped = append(skipped, n.Path)
			skippedItems = append(skippedItems, map[string]any{"path": n.Path, "reason": "unchanged"})
			continue
		}
		op := "update"
		if m == nil || m.deleted {
			op = "create"
		}
		merged = append(merged, n.Path)
		s.commitMainLocked(sp, n.Path, n.SHA, n.Size, n.Media, n.Mode)
		mergedItems = append(mergedItems, map[string]any{"path": n.Path, "op": op, "entry_id": sp.files[k].entryID,
			"version_id": sp.files[k].latest().id})
	}
	if len(in.Paths) == 0 {
		b.state = "merged"
	} else {
		for _, k := range keys {
			if skip[k] != "symlink" {
				delete(b.nodes, k)
			}
		}
	}
	state := "active"
	if b.state == "merged" {
		state = "merged"
	}
	out := map[string]any{"branch_id": b.id, "state": state, "merged": merged, "skipped": skipped,
		"merged_items": mergedItems, "skipped_items": skippedItems}
	s.idemEnd(ik, 200, out, "", input)
	writeJSON(w, 200, out)
}

func (s *Server) putObject(w http.ResponseWriter, r *http.Request) {
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 16<<20))
	if err != nil {
		fail(w, 413, "payload_too_large", "object over 16 MiB", nil)
		return
	}
	sha := r.PathValue("sha")
	if sum(data) != sha {
		fail(w, 422, "checksum_mismatch", "name is not the sha256 of the body", nil)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	sp := s.spaceLocked(r.PathValue("s"))
	b, ok := s.branchOf(w, sp, r.PathValue("b"), true)
	if !ok {
		return
	}
	s.blobs[sha] = data
	b.objects[sha] = true
	w.WriteHeader(201)
}

func (s *Server) getObject(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	sp := s.spaceLocked(r.PathValue("s"))
	b, ok := s.branchOf(w, sp, r.PathValue("b"), false)
	if !ok {
		s.mu.Unlock()
		return
	}
	sha := r.PathValue("sha")
	if !b.objects[sha] {
		s.mu.Unlock()
		fail(w, 404, "not_found", "no such object", nil)
		return
	}
	data := s.blobs[sha]
	s.mu.Unlock()
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	w.Header().Set("Content-Type", "application/octet-stream")
	if r.Method != http.MethodHead {
		w.Write(data)
	}
}

const partSize = 8 << 20

func (s *Server) createUpload(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	var in struct {
		Path  string `json:"path"`
		Size  int64  `json:"size"`
		Media string `json:"media_type"`
		Sum   string `json:"checksum_sha256"`
	}
	if err := json.Unmarshal(raw, &in); err != nil {
		fail(w, 422, "invalid_request", "bad body", nil)
		return
	}
	if !s.validPath(w, in.Path) {
		return
	}
	q := r.URL.Query()
	s.mu.Lock()
	defer s.mu.Unlock()
	sp := s.spaceLocked(r.PathValue("s"))
	b, ok := s.branchOf(w, sp, q.Get("branch"), true)
	if !ok {
		return
	}
	input := r.URL.String() + sum(raw)
	ik, done := s.idemBegin(w, r, input)
	if done {
		return
	}
	u := &upload{id: s.nextID("up"), spaceID: r.PathValue("s"), path: in.Path, media: in.Media, sum: in.Sum,
		mode: q.Get("mode"), size: in.Size, partSize: partSize, parts: map[int][]byte{}}
	if b != nil {
		u.branchID = b.id
	}
	s.uploads[u.id] = u
	out := map[string]any{"id": u.id, "path": u.path, "part_size": u.partSize,
		"expires_at": time.Now().UTC().Add(24 * time.Hour).Format(time.RFC3339)}
	s.idemEnd(ik, 201, out, "", input)
	writeJSON(w, 201, out)
}

func (s *Server) uploadParts(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Parts []int `json:"part_numbers"`
	}
	if err := json.NewDecoder(r.Body).Decode(&in); err != nil || len(in.Parts) == 0 || len(in.Parts) > 128 {
		fail(w, 422, "invalid_request", "part_numbers", map[string]any{"field": "part_numbers"})
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	u := s.uploads[r.PathValue("id")]
	if u == nil {
		fail(w, 404, "not_found", "no such upload", nil)
		return
	}
	data := []map[string]any{}
	for _, n := range in.Parts {
		if _, have := u.parts[n]; have {
			continue
		}
		data = append(data, map[string]any{"part_number": n,
			"url": fmt.Sprintf("http://%s/__fake/part/%s/%d", r.Host, u.id, n)})
	}
	writeJSON(w, 200, map[string]any{"data": data,
		"expires_at":       time.Now().UTC().Add(5 * time.Minute).Format(time.RFC3339),
		"required_headers": map[string]string{"content-type": "application/octet-stream"}})
}

// putPart is the presigned URL: it is unauthenticated and must never accept the API key.
func (s *Server) putPart(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Authorization") != "" {
		http.Error(w, "the API key must not reach the object store", http.StatusBadRequest)
		return
	}
	n, err := strconv.Atoi(r.PathValue("n"))
	if err != nil {
		http.Error(w, "bad part", http.StatusBadRequest)
		return
	}
	data, err := io.ReadAll(r.Body)
	if err != nil {
		http.Error(w, "read", http.StatusBadRequest)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	u := s.uploads[r.PathValue("id")]
	if u == nil {
		http.Error(w, "no upload", http.StatusNotFound)
		return
	}
	u.parts[n] = data
	w.Header().Set("ETag", `"`+sum(data)+`"`)
}

func (s *Server) completeUpload(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	u := s.uploads[r.PathValue("id")]
	if u == nil {
		fail(w, 404, "not_found", "no such upload", nil)
		return
	}
	if u.done {
		w.Header().Set("ETag", u.etag)
		writeJSON(w, 200, u.resp)
		return
	}
	var all bytes.Buffer
	for n := 1; ; n++ {
		p, ok := u.parts[n]
		if !ok {
			break
		}
		all.Write(p)
	}
	if int64(all.Len()) != u.size || b64sum(all.Bytes()) != u.sum {
		fail(w, 422, "checksum_mismatch", "parts do not match the declared size and checksum", nil)
		return
	}
	sp := s.spaceLocked(u.spaceID)
	b, ok := s.branchOf(w, sp, u.branchID, true)
	if !ok {
		return
	}
	st, resp, etag := s.commitFile(sp, b, u.path, all.Bytes(), u.media, u.mode)
	u.done, u.etag, u.resp, u.parts = true, etag, resp, nil
	w.Header().Set("ETag", etag)
	writeJSON(w, st, resp)
}
