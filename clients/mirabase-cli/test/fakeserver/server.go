// Package fakeserver is an in-process fake of the branch API, for CLI tests only.
//
// It follows the /v2 specification: an overlay with read-through to main, conflict detection by base_version_id,
// all-or-nothing merges, checkpoints that store only the branch's own changes, and allowlist masking.
package fakeserver

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/pathkey"
)

// Options configures the fake server.
type Options struct {
	Key string
	// MinimalMain makes nodes read through to main carry only the base DevTreeNode fields, to exercise the client's
	// HEAD fallback.
	MinimalMain bool
}

type version struct {
	id, sha, media string
	size           int64
	mode           string
}

type mainFile struct {
	path     string
	entryID  string
	versions []*version
	deleted  bool
	updated  time.Time
}

func (m *mainFile) latest() *version { return m.versions[len(m.versions)-1] }

type bnode struct {
	Path, Op, Kind, SHA, Mode, Media, Target string
	Size                                     int64
	BaseEntry, BaseVersion, ETag             string
	Updated                                  time.Time
}

type checkpoint struct {
	id, name string
	git      json.RawMessage
	created  time.Time
	nodes    map[string]*bnode
}

type branch struct {
	id, name, parent, state string
	baseSeq, resetSeq       int64
	expires, updated        time.Time
	nodes                   map[string]*bnode
	cps                     []*checkpoint
	objects                 map[string]bool
}

type event struct {
	Seq     int64
	Branch  string
	Op      string
	Entry   string
	Path    string
	Version string
	Key     string
}

type space struct {
	id       string
	files    map[string]*mainFile
	dirs     map[string]string
	branches map[string]*branch
	events   []*event
}

type upload struct {
	id, spaceID, branchID, path, media, sum, mode string
	size, partSize                                int64
	parts                                         map[int][]byte
	done                                          bool
	etag                                          string
	resp                                          any
}

type idemRec struct {
	status int
	body   []byte
	etag   string
	input  string
}

// Server is the fake server.
type Server struct {
	opt Options
	mu  sync.Mutex
	// changed is closed when a new event arrives; long polls wait on it.
	changed  chan struct{}
	spaces   map[string]*space
	blobs    map[string][]byte
	idem     map[string]*idemRec
	uploads  map[string]*upload
	waiters  int
	seq      int64
	ids      int64
	memory   []byte
	requests map[string]int
	bytesOut int64
	fault    *fault
	minSeq   int64
	mux      *http.ServeMux
}

type fault struct {
	Status int    `json:"status"`
	Code   string `json:"code"`
	Match  string `json:"match"`
	Count  int    `json:"count"`
}

// hits reports whether the fault applies to the request. Match may hold several alternatives separated by |.
func (f *fault) hits(req string) bool {
	for _, m := range strings.Split(f.Match, "|") {
		if strings.Contains(req, m) {
			return true
		}
	}
	return false
}

// New builds a fake server.
func New(opt Options) *Server {
	s := &Server{
		opt: opt, changed: make(chan struct{}), spaces: map[string]*space{}, blobs: map[string][]byte{},
		idem: map[string]*idemRec{}, uploads: map[string]*upload{}, requests: map[string]int{},
		memory: []byte("# Memory\n\nfake memory view\n"),
	}
	m := http.NewServeMux()
	s.mux = m
	m.HandleFunc("POST /v2/spaces/{s}/branches", s.auth(s.createBranch))
	m.HandleFunc("GET /v2/spaces/{s}/branches", s.auth(s.listBranches))
	m.HandleFunc("GET /v2/spaces/{s}/branches/{b}", s.auth(s.getBranch))
	m.HandleFunc("PATCH /v2/spaces/{s}/branches/{b}", s.auth(s.patchBranch))
	m.HandleFunc("DELETE /v2/spaces/{s}/branches/{b}", s.auth(s.abandonBranch))
	m.HandleFunc("POST /v2/spaces/{s}/branches/{b}/checkpoints", s.auth(s.createCheckpoint))
	m.HandleFunc("GET /v2/spaces/{s}/branches/{b}/checkpoints", s.auth(s.listCheckpoints))
	m.HandleFunc("POST /v2/spaces/{s}/branches/{b}/rollback", s.auth(s.rollback))
	m.HandleFunc("GET /v2/spaces/{s}/branches/{b}/diff", s.auth(s.diff))
	m.HandleFunc("POST /v2/spaces/{s}/branches/{b}/merge", s.auth(s.merge))
	m.HandleFunc("PUT /v2/spaces/{s}/branches/{b}/objects/{sha}", s.auth(s.putObject))
	m.HandleFunc("GET /v2/spaces/{s}/branches/{b}/objects/{sha}", s.auth(s.getObject))
	m.HandleFunc("HEAD /v2/spaces/{s}/branches/{b}/objects/{sha}", s.auth(s.getObject))
	m.HandleFunc("PUT /v2/spaces/{s}/files", s.auth(s.putFile))
	m.HandleFunc("POST /v2/spaces/{s}/files/batch", s.auth(s.batchFiles))
	m.HandleFunc("GET /v2/spaces/{s}/files", s.auth(s.getFile))
	m.HandleFunc("HEAD /v2/spaces/{s}/files", s.auth(s.getFile))
	m.HandleFunc("DELETE /v2/spaces/{s}/files", s.auth(s.deleteFile))
	m.HandleFunc("GET /v2/spaces/{s}/tree", s.auth(s.tree))
	m.HandleFunc("POST /v2/spaces/{s}/tree/operations", s.auth(s.treeOps))
	m.HandleFunc("GET /v2/spaces/{s}/changes", s.auth(s.changes))
	m.HandleFunc("POST /v2/spaces/{s}/uploads", s.auth(s.createUpload))
	m.HandleFunc("POST /v2/uploads/{id}/parts", s.auth(s.uploadParts))
	m.HandleFunc("POST /v2/uploads/{id}/complete", s.auth(s.completeUpload))
	m.HandleFunc("PUT /__fake/part/{id}/{n}", s.putPart)
	m.HandleFunc("GET /__fake/stats", s.stats)
	m.HandleFunc("POST /__fake/fault", s.setFault)
	m.HandleFunc("POST /__fake/memory", s.setMemory)
	m.HandleFunc("POST /__fake/expire", s.expireCursors)
	m.HandleFunc("GET /__fake/grep", s.grep)
	return s
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) { s.mux.ServeHTTP(w, r) }

type ctx struct {
	sp *space
	id string
}

func (s *Server) auth(h func(http.ResponseWriter, *http.Request)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+s.opt.Key {
			fail(w, 401, "unauthorized", "bad key", nil)
			return
		}
		s.mu.Lock()
		s.requests[r.Method+" "+routeOf(r)]++
		if f := s.fault; f != nil && f.Count != 0 && f.hits(r.Method+" "+r.URL.Path) {
			if f.Count > 0 {
				f.Count--
			}
			st, code := f.Status, f.Code
			s.mu.Unlock()
			fail(w, st, code, "injected", nil)
			return
		}
		s.mu.Unlock()
		h(w, r)
	}
}

func routeOf(r *http.Request) string {
	p := r.URL.Path
	if i := strings.Index(p, "/branches/"); i >= 0 {
		return p[:i] + "/branches"
	}
	return p
}

func fail(w http.ResponseWriter, status int, code, msg string, extra map[string]any) {
	body := map[string]any{"code": code, "status": status, "message": msg, "request_id": "req_fake",
		"retryable": status >= 500 || status == 429}
	for k, v := range extra {
		body[k] = v
	}
	if code == "space_busy" {
		w.Header().Set("Retry-After", "1")
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(map[string]any{"error": body})
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func (s *Server) spaceLocked(id string) *space {
	sp := s.spaces[id]
	if sp == nil {
		sp = &space{id: id, files: map[string]*mainFile{}, dirs: map[string]string{}, branches: map[string]*branch{}}
		s.spaces[id] = sp
	}
	return sp
}

func (s *Server) nextID(prefix string) string {
	s.ids++
	return fmt.Sprintf("%s_%d", prefix, s.ids)
}

func keyOf(p string) string {
	if p == "/" {
		return "/"
	}
	parts := strings.Split(strings.TrimPrefix(p, "/"), "/")
	for i := range parts {
		parts[i] = pathkey.Key(parts[i])
	}
	return "/" + strings.Join(parts, "/")
}

func withinKey(k, root string) bool {
	return root == "/" || k == root || strings.HasPrefix(k, root+"/")
}

func (s *Server) emitLocked(sp *space, branchID, op, entry, path, ver string) {
	s.seq++
	if branchID != "" {
		// The branch half is a compacted log: only the latest event per path is kept, and it tells readers which paths
		// to reread.
		key := keyOf(path)
		sp.events = slices.DeleteFunc(sp.events, func(e *event) bool { return e.Branch == branchID && e.Key == key })
	}
	sp.events = append(sp.events, &event{Seq: s.seq, Branch: branchID, Op: op, Entry: entry, Path: path, Version: ver, Key: keyOf(path)})
	close(s.changed)
	s.changed = make(chan struct{})
}

func unq(e string) string { return strings.Trim(e, `"`) }

// branchOf resolves the branch named by ?branch=. Writes require an active branch.
func (s *Server) branchOf(w http.ResponseWriter, sp *space, id string, write bool) (*branch, bool) {
	if id == "" {
		return nil, true
	}
	b := sp.branches[id]
	if b == nil {
		for _, c := range sp.branches {
			if c.name == id {
				b = c
			}
		}
	}
	if b == nil {
		fail(w, 404, "branch_not_found", "no such branch", nil)
		return nil, false
	}
	if write && b.state != "active" {
		fail(w, 409, "branch_not_active", "branch is not active", nil)
		return nil, false
	}
	return b, true
}

// visible is a read in two steps: the overlay, then read-through to main's latest version.
type visible struct {
	path, kind, sha, media, mode, target, etag, entry, version string
	size                                                       int64
	updated                                                    time.Time
	fromMain                                                   bool
}

func (s *Server) lookup(sp *space, b *branch, key string) *visible {
	if b != nil {
		if n := b.nodes[key]; n != nil {
			if n.Op == "delete" {
				return nil
			}
			return nodeView(n)
		}
	}
	if m := sp.files[key]; m != nil && !m.deleted {
		return mainView(m)
	}
	return nil
}

func nodeView(n *bnode) *visible {
	return &visible{path: n.Path, kind: n.Kind, sha: n.SHA, media: n.Media, mode: n.Mode, target: n.Target,
		etag: n.ETag, size: n.Size, updated: n.Updated, entry: n.BaseEntry}
}

func mainView(m *mainFile) *visible {
	v := m.latest()
	return &visible{path: m.path, kind: "file", sha: v.sha, media: v.media, mode: v.mode, etag: `"` + v.id + `"`,
		size: v.size, updated: m.updated, entry: m.entryID, version: v.id, fromMain: true}
}

// listing returns every file of a view, indexed by normalised path.
func (s *Server) listing(sp *space, b *branch) (map[string]*visible, map[string]string) {
	out := map[string]*visible{}
	dirs := map[string]string{}
	for k, m := range sp.files {
		if m.deleted {
			continue
		}
		if b != nil {
			if n := b.nodes[k]; n != nil {
				continue
			}
		}
		out[k] = mainView(m)
	}
	for k, p := range sp.dirs {
		if b != nil {
			if n := b.nodes[k]; n != nil && n.Op == "delete" {
				continue
			}
		}
		dirs[k] = p
	}
	if b != nil {
		for k, n := range b.nodes {
			if n.Op == "delete" {
				continue
			}
			if n.Kind == "dir" {
				dirs[k] = n.Path
				continue
			}
			out[k] = nodeView(n)
		}
	}
	addParents := func(p string) {
		for {
			d, _ := pathkey.Split(p)
			if d == "/" {
				return
			}
			dirs[keyOf(d)] = d
			p = d
		}
	}
	for _, v := range out {
		addParents(v.path)
	}
	for _, p := range dirs {
		addParents(p)
	}
	return out, dirs
}

func (s *Server) validPath(w http.ResponseWriter, p string) bool {
	if pathkey.Validate(p) != nil || p == "/" {
		fail(w, 422, "invalid_path", "invalid path", map[string]any{"field": "path"})
		return false
	}
	if keyOf(p) == "/.mirabase" || strings.HasPrefix(keyOf(p), "/.mirabase/") {
		if keyOf(p) == keyOf("/.mirabase/memory/MEMORY.md") {
			fail(w, 405, "virtual_file", "virtual file", nil)
			return false
		}
		fail(w, 403, "reserved_path", "reserved path", nil)
		return false
	}
	return true
}

// checkParents reports whether no ancestor of p is a file.
func checkParents(files map[string]*visible, p string) bool {
	for {
		d, _ := pathkey.Split(p)
		if d == "/" {
			return true
		}
		if files[keyOf(d)] != nil {
			return false
		}
		p = d
	}
}

func (s *Server) idemBegin(w http.ResponseWriter, r *http.Request, input string) (string, bool) {
	k := r.Header.Get("Idempotency-Key")
	if k == "" {
		return "", false
	}
	if rec := s.idem[k]; rec != nil {
		if rec.input != input {
			fail(w, 409, "conflict", "idempotency key reused", nil)
			return k, true
		}
		if rec.etag != "" {
			w.Header().Set("ETag", rec.etag)
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(rec.status)
		w.Write(rec.body)
		return k, true
	}
	return k, false
}

func (s *Server) idemEnd(k string, status int, v any, etag, input string) {
	if k == "" {
		return
	}
	b, _ := json.Marshal(v)
	s.idem[k] = &idemRec{status: status, body: b, etag: etag, input: input}
}

func sum(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

func b64sum(b []byte) string {
	h := sha256.Sum256(b)
	return base64.StdEncoding.EncodeToString(h[:])
}

// writeBranchLocked writes a branch node. The first write to a path records its base, which merge uses to detect
// conflicts.
func (s *Server) writeBranchLocked(sp *space, b *branch, p string, n *bnode) {
	k := keyOf(p)
	old := b.nodes[k]
	if old != nil {
		n.BaseEntry, n.BaseVersion = old.BaseEntry, old.BaseVersion
	} else if m := sp.files[k]; m != nil && !m.deleted {
		n.BaseEntry, n.BaseVersion = m.entryID, m.latest().id
	}
	n.Path = p
	n.Updated = time.Now().UTC()
	b.nodes[k] = n
	b.updated = n.Updated
}

func (s *Server) commitFile(sp *space, b *branch, p string, data []byte, media, mode string) (status int, resp any, etag string) {
	k := keyOf(p)
	sha := sum(data)
	s.blobs[sha] = data
	cur := s.lookup(sp, b, k)
	if b != nil {
		if mode == "" {
			mode = "644"
			if cur != nil && cur.mode != "" {
				mode = cur.mode
			}
		}
		if cur != nil && cur.kind == "file" && cur.sha == sha && cur.media == media && cur.mode == mode {
			return 200, map[string]any{"path": p, "etag": cur.etag, "version_id": unq(cur.etag), "version_created": false,
				"sha256": sha, "size_bytes": len(data), "mode": mode}, cur.etag
		}
		etag = `"` + s.nextID("bv") + `"`
		s.writeBranchLocked(sp, b, p, &bnode{Op: "put", Kind: "file", SHA: sha, Size: int64(len(data)), Mode: mode, Media: media, ETag: etag})
		op := "update"
		if cur == nil {
			op = "create"
		}
		s.emitLocked(sp, b.id, op, "", p, unq(etag))
		st := 200
		if cur == nil {
			st = 201
		}
		return st, map[string]any{"path": p, "etag": etag, "version_id": unq(etag), "version_created": true,
			"sha256": sha, "size_bytes": len(data), "mode": mode}, etag
	}
	m := sp.files[k]
	if m != nil && !m.deleted && m.latest().sha == sha && m.latest().media == media {
		e := `"` + m.latest().id + `"`
		return 200, map[string]any{"entry": entryOf(m), "version_id": m.latest().id, "version_created": false}, e
	}
	if mode == "" {
		mode = "644"
	}
	return s.commitMainLocked(sp, p, sha, int64(len(data)), media, mode)
}

func entryOf(m *mainFile) map[string]any {
	v := m.latest()
	return map[string]any{"id": m.entryID, "title": m.path, "latest_version_id": v.id, "metadata": map[string]any{},
		"file":      map[string]any{"path": m.path, "size": v.size, "media_type": v.media, "etag": `"` + v.id + `"`},
		"knowledge": map[string]any{"state": "readable"}, "memory": nil, "access": map[string]any{}}
}

func (s *Server) commitMainLocked(sp *space, p, sha string, size int64, media, mode string) (int, any, string) {
	k := keyOf(p)
	m := sp.files[k]
	st, op := 200, "update"
	if m == nil || m.deleted {
		if m == nil {
			m = &mainFile{path: p, entryID: s.nextID("ent")}
			sp.files[k] = m
		}
		m.deleted = false
		st, op = 201, "create"
	}
	v := &version{id: s.nextID("ver"), sha: sha, media: media, size: size, mode: mode}
	m.versions = append(m.versions, v)
	m.updated = time.Now().UTC()
	s.emitLocked(sp, "", op, m.entryID, p, v.id)
	etag := `"` + v.id + `"`
	return st, map[string]any{"entry": entryOf(m), "version_id": v.id, "version_created": true}, etag
}

func (s *Server) putFile(w http.ResponseWriter, r *http.Request) {
	p := r.URL.Query().Get("path")
	if !s.validPath(w, p) {
		return
	}
	data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 16<<20))
	if err != nil {
		fail(w, 413, "payload_too_large", "use uploads", nil)
		return
	}
	media := r.Header.Get("Content-Type")
	if media == "" {
		media = "application/octet-stream"
	}
	mode := r.URL.Query().Get("mode")
	if mode != "" && mode != "644" && mode != "755" {
		fail(w, 422, "invalid_mode", "mode must be 644 or 755", map[string]any{"field": "mode"})
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	sp := s.spaceLocked(r.PathValue("s"))
	b, ok := s.branchOf(w, sp, r.URL.Query().Get("branch"), true)
	if !ok {
		return
	}
	if b == nil && mode != "" {
		fail(w, 422, "invalid_mode", "mode needs branch", nil)
		return
	}
	input := r.URL.String() + sum(data)
	ik, done := s.idemBegin(w, r, input)
	if done {
		return
	}
	files, dirs := s.listing(sp, b)
	k := keyOf(p)
	if _, isDir := dirs[k]; isDir {
		fail(w, 409, "path_conflict", "a directory is there", nil)
		return
	}
	if !checkParents(files, p) {
		fail(w, 409, "not_a_directory", "a parent is a file", nil)
		return
	}
	cur := s.lookup(sp, b, k)
	if im := r.Header.Get("If-Match"); im != "" {
		if cur == nil || (im != "*" && cur.etag != im) {
			extra := map[string]any{}
			if cur != nil {
				extra["current_version_id"] = unq(cur.etag)
			}
			fail(w, 412, "precondition_failed", "stale", extra)
			return
		}
	}
	if r.Header.Get("If-None-Match") == "*" && cur != nil {
		fail(w, 412, "precondition_failed", "exists", nil)
		return
	}
	st, resp, etag := s.commitFile(sp, b, p, data, media, mode)
	s.idemEnd(ik, st, resp, etag, input)
	w.Header().Set("ETag", etag)
	writeJSON(w, st, resp)
}

// batchFiles implements POST files/batch for puts: each item commits on its own, in order, with one result each.
func (s *Server) batchFiles(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Items []struct {
			Op        string `json:"op"`
			Path      string `json:"path"`
			Content   string `json:"content"`
			MediaType string `json:"media_type"`
		} `json:"items"`
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<20))
	if err != nil {
		fail(w, 413, "payload_too_large", "batch over 1 MiB", nil)
		return
	}
	if json.Unmarshal(body, &req) != nil || len(req.Items) == 0 || len(req.Items) > 50 {
		fail(w, 422, "validation_error", "1 to 50 items", map[string]any{"field": "items"})
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	sp := s.spaceLocked(r.PathValue("s"))
	b, ok := s.branchOf(w, sp, r.URL.Query().Get("branch"), true)
	if !ok {
		return
	}
	input := r.URL.String() + sum(body)
	ik, done := s.idemBegin(w, r, input)
	if done {
		return
	}
	results := make([]map[string]any, 0, len(req.Items))
	for _, it := range req.Items {
		res := map[string]any{"path": it.Path}
		itemErr := func(st int, code string) {
			res["status"] = st
			res["error"] = map[string]any{"code": code, "status": st, "message": code, "retryable": false}
		}
		switch {
		case it.Op != "put":
			itemErr(422, "validation_error")
		case len(it.Content) > 64<<10:
			itemErr(413, "payload_too_large")
		default:
			files, dirs := s.listing(sp, b)
			k := keyOf(it.Path)
			if _, isDir := dirs[k]; isDir {
				itemErr(409, "path_conflict")
				break
			}
			if !checkParents(files, it.Path) {
				itemErr(409, "not_a_directory")
				break
			}
			media := it.MediaType
			if media == "" {
				media = "text/plain"
			}
			st, resp, _ := s.commitFile(sp, b, it.Path, []byte(it.Content), media, "")
			res["status"] = st
			if b != nil {
				res["branch_write"] = resp
			} else {
				res["write"] = resp
			}
		}
		results = append(results, res)
	}
	out := map[string]any{"data": results}
	s.idemEnd(ik, 200, out, "", input)
	writeJSON(w, 200, out)
}

func (s *Server) getFile(w http.ResponseWriter, r *http.Request) {
	p := r.URL.Query().Get("path")
	k := keyOf(p)
	if k == keyOf("/.mirabase/memory/MEMORY.md") {
		s.mu.Lock()
		b := s.memory
		s.mu.Unlock()
		w.Header().Set("ETag", `"`+sum(b)+`"`)
		w.Header().Set("Content-Type", "text/markdown")
		w.Header().Set("Content-Length", strconv.Itoa(len(b)))
		if r.Method != http.MethodHead {
			w.Write(b)
		}
		return
	}
	s.mu.Lock()
	sp := s.spaceLocked(r.PathValue("s"))
	b, ok := s.branchOf(w, sp, r.URL.Query().Get("branch"), false)
	if !ok {
		s.mu.Unlock()
		return
	}
	v := s.lookup(sp, b, k)
	if v == nil || v.kind != "file" {
		s.mu.Unlock()
		fail(w, 404, "not_found", "no such file", nil)
		return
	}
	data := s.blobs[v.sha]
	s.mu.Unlock()
	// view=text answers JSON (file-views.ts), whole or one window of it; the other views are not faked.
	q := r.URL.Query()
	view := q.Get("view")
	if view == "" {
		view = "raw"
	}
	if view != "raw" && view != "text" {
		fail(w, 422, "validation_error", "view must be one of raw, meta, text, table, recognized", map[string]any{"field": "view"})
		return
	}
	if (q.Has("offset") || q.Has("max_chars")) && view != "text" {
		fail(w, 422, "validation_error", "offset and max_chars are for view=text", map[string]any{"field": "offset"})
		return
	}
	if view == "text" {
		if r.Method == http.MethodHead {
			fail(w, 422, "validation_error", "unknown query parameter", map[string]any{"field": "view"})
			return
		}
		body := map[string]any{"entry_id": v.entry, "version_id": v.version, "view": "text", "text": string(data)}
		if b != nil {
			body = map[string]any{"branch_id": b.id, "path": v.path, "view": "text", "text": string(data)}
		}
		if q.Has("offset") || q.Has("max_chars") {
			offset, ok1 := windowInt(w, q, "offset", 0, 2_000_000, 0)
			maxChars, ok2 := windowInt(w, q, "max_chars", 1, 100_000, 16_000)
			if !ok1 || !ok2 {
				return
			}
			body["text"], body["content_window"] = windowContent(string(data), offset, maxChars)
		}
		writeJSON(w, 200, body)
		return
	}
	w.Header().Set("ETag", v.etag)
	w.Header().Set("Content-Type", v.media)
	w.Header().Set("Accept-Ranges", "bytes")
	from, to, partial := 0, len(data)-1, false
	if rg := r.Header.Get("Range"); rg != "" && r.Method == http.MethodGet {
		ir := r.Header.Get("If-Range")
		if ir == "" || ir == v.etag {
			if a, c, ok := parseRange(rg, len(data)); ok {
				from, to, partial = a, c, true
			} else {
				w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", len(data)))
				fail(w, 416, "range_not_satisfiable", "bad range", nil)
				return
			}
		}
	}
	w.Header().Set("Content-Length", strconv.Itoa(to-from+1))
	if partial {
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", from, to, len(data)))
		w.WriteHeader(http.StatusPartialContent)
	}
	if r.Method == http.MethodHead {
		return
	}
	n, _ := w.Write(data[from : to+1])
	s.mu.Lock()
	s.bytesOut += int64(n)
	s.mu.Unlock()
}

// windowInt reads one window parameter as developer-file-routes.ts does: up to seven digits within the range, or a
// 422; absent, the fallback. A second failure after the first writes nothing more.
func windowInt(w http.ResponseWriter, q map[string][]string, name string, lo, hi, fallback int) (int, bool) {
	vals := q[name]
	if len(vals) == 0 {
		return fallback, true
	}
	n, err := strconv.Atoi(vals[0])
	if err != nil || len(vals[0]) > 7 || strings.Trim(vals[0], "0123456789") != "" || n < lo || n > hi {
		fail(w, 422, "validation_error", fmt.Sprintf("%s must be an integer from %d to %d", name, lo, hi), map[string]any{"field": name})
		return 0, false
	}
	return n, true
}

// windowContent cuts [offset, offset+maxChars) in code points, as contracts/read-window.ts: a window that does not
// reach the end stops after its last newline when that lies in its last fifth. The outline is left empty.
func windowContent(text string, offset, maxChars int) (string, map[string]any) {
	runes := []rune(text)
	total := len(runes)
	start := min(offset, total)
	end := min(start+maxChars, total)
	truncated := end < total
	if truncated {
		floor := start + (end-start)*4/5
		for i := end - 1; i >= floor; i-- {
			if runes[i] == '\n' {
				end = i + 1
				break
			}
		}
	}
	window := map[string]any{"offset": start, "returned_chars": end - start, "total_chars": total, "truncated": truncated}
	if truncated {
		window["next_offset"] = end
	}
	if truncated || start > 0 {
		window["outline"] = []any{}
	}
	return string(runes[start:end]), window
}

func parseRange(h string, size int) (int, int, bool) {
	spec, ok := strings.CutPrefix(h, "bytes=")
	if !ok {
		return 0, 0, false
	}
	a, c, ok := strings.Cut(spec, "-")
	if !ok {
		return 0, 0, false
	}
	from, err := strconv.Atoi(a)
	if err != nil || from >= size {
		return 0, 0, false
	}
	to := size - 1
	if c != "" {
		if to, err = strconv.Atoi(c); err != nil {
			return 0, 0, false
		}
	}
	return from, min(to, size-1), true
}

func (s *Server) deleteFile(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	sp := s.spaceLocked(r.PathValue("s"))
	b, ok := s.branchOf(w, sp, r.URL.Query().Get("branch"), true)
	if !ok {
		return
	}
	p := r.URL.Query().Get("path")
	v := s.lookup(sp, b, keyOf(p))
	if v == nil {
		fail(w, 404, "not_found", "no such file", nil)
		return
	}
	s.deleteOneLocked(sp, b, p)
	writeJSON(w, 200, map[string]any{"entry_id": v.entry, "deleted": true})
}

func (s *Server) deleteOneLocked(sp *space, b *branch, p string) {
	k := keyOf(p)
	if b != nil {
		n := b.nodes[k]
		_, onMain := sp.files[k]
		if onMain && sp.files[k].deleted {
			onMain = false
		}
		if !onMain && n != nil {
			delete(b.nodes, k)
			if _, d := sp.dirs[k]; !d {
				s.emitLocked(sp, b.id, "delete", "", p, "")
				return
			}
		}
		s.writeBranchLocked(sp, b, p, &bnode{Op: "delete", Kind: "file"})
		s.emitLocked(sp, b.id, "delete", "", p, "")
		return
	}
	if m := sp.files[k]; m != nil {
		m.deleted = true
		s.emitLocked(sp, "", "delete", m.entryID, p, "")
	}
}

func (s *Server) tree(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	q := r.URL.Query()
	sp := s.spaceLocked(r.PathValue("s"))
	b, ok := s.branchOf(w, sp, q.Get("branch"), false)
	if !ok {
		return
	}
	root := q.Get("path")
	if root == "" {
		root = "/"
	}
	// As the real route (requests/cloud-resource-input.ts, developer-tree-routes.ts): a page is 20 nodes without
	// limit and at most 100, and a value outside the range or an unknown recursive is refused, not adjusted.
	limit := 20
	if raw := q.Get("limit"); raw != "" {
		l, err := strconv.Atoi(raw)
		if err != nil || l < 1 || l > 100 {
			fail(w, 422, "validation_error", "limit must be an integer between 1 and 100", map[string]any{"field": "limit"})
			return
		}
		limit = l
	}
	if rec := q.Get("recursive"); rec != "" && rec != "true" && rec != "false" {
		fail(w, 422, "validation_error", "recursive must be true or false", map[string]any{"field": "recursive"})
		return
	}
	rk := keyOf(root)
	files, dirs := s.listing(sp, b)
	type item struct {
		key string
		v   map[string]any
	}
	var items []item
	node := func(k string, v *visible) map[string]any {
		_, name := pathkey.Split(v.path)
		m := map[string]any{"path": v.path, "name": name, "kind": v.kind, "updated_at": v.updated.Format(time.RFC3339Nano)}
		if v.entry != "" {
			m["entry_id"] = v.entry
		}
		if v.fromMain && s.opt.MinimalMain {
			return m
		}
		m["size_bytes"] = v.size
		m["etag"] = v.etag
		if v.version != "" {
			// A file of main carries its current version, as developerTreeNode does.
			m["version_id"] = v.version
			m["modified_at"] = v.updated.Format(time.RFC3339Nano)
		}
		m["sha256"] = v.sha
		m["mode"] = v.mode
		m["media_type"] = v.media
		if v.kind == "symlink" {
			m["link_target"] = v.target
		}
		return m
	}
	if v := files[rk]; v != nil {
		items = append(items, item{rk, node(rk, v)})
	} else {
		if _, isDir := dirs[rk]; !isDir && rk != "/" {
			fail(w, 404, "not_found", "no such path", nil)
			return
		}
		recursive := q.Get("recursive") == "true"
		match := func(k string) bool {
			if k == rk || !withinKey(k, rk) {
				return false
			}
			if recursive {
				return true
			}
			rest := strings.TrimPrefix(strings.TrimPrefix(k, rk), "/")
			return !strings.Contains(rest, "/")
		}
		for k, v := range files {
			if match(k) {
				items = append(items, item{k, node(k, v)})
			}
		}
		now := time.Now().UTC().Format(time.RFC3339Nano)
		for k, p := range dirs {
			if match(k) {
				_, name := pathkey.Split(p)
				items = append(items, item{k, map[string]any{"path": p, "name": name, "kind": "dir", "updated_at": now}})
			}
		}
	}
	sort.Slice(items, func(a, c int) bool { return items[a].key < items[c].key })
	off, _ := strconv.Atoi(q.Get("cursor"))
	off = min(max(off, 0), len(items))
	end := min(off+limit, len(items))
	data := make([]map[string]any, 0, end-off)
	for _, it := range items[off:end] {
		data = append(data, it.v)
	}
	out := map[string]any{"data": data, "changes_cursor": cursorOf(r.PathValue("s"), q.Get("branch"), s.seq)}
	if end < len(items) {
		out["next_cursor"] = strconv.Itoa(end)
	}
	writeJSON(w, 200, out)
}

func cursorOf(sp, b string, seq int64) string { return fmt.Sprintf("ch1.%s.%s.%d", sp, b, seq) }

type treeOp struct {
	Op        string `json:"op"`
	Path      string `json:"path"`
	From      string `json:"from"`
	To        string `json:"to"`
	Recursive bool   `json:"recursive"`
	Target    string `json:"target"`
	Mode      string `json:"mode"`
}

type opErr struct {
	status int
	code   string
}

func (s *Server) treeOps(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	var in struct {
		Operations []treeOp `json:"operations"`
	}
	if err := json.Unmarshal(raw, &in); err != nil || len(in.Operations) == 0 {
		fail(w, 422, "invalid_request", "bad body", nil)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	sp := s.spaceLocked(r.PathValue("s"))
	b, ok := s.branchOf(w, sp, r.URL.Query().Get("branch"), true)
	if !ok {
		return
	}
	input := r.URL.String() + sum(raw)
	ik, done := s.idemBegin(w, r, input)
	if done {
		return
	}
	// Atomic: run on a copy and swap it in only when everything succeeds.
	var snap map[string]*bnode
	var evCount = len(sp.events)
	var dirsSnap map[string]string
	if b != nil {
		snap = map[string]*bnode{}
		for k, v := range b.nodes {
			c := *v
			snap[k] = &c
		}
	} else {
		dirsSnap = map[string]string{}
		for k, v := range sp.dirs {
			dirsSnap[k] = v
		}
	}
	seq := s.seq
	for _, op := range in.Operations {
		if e := s.applyTreeOp(sp, b, op); e != nil {
			if b != nil {
				b.nodes = snap
			} else {
				sp.dirs = dirsSnap
			}
			sp.events = sp.events[:evCount]
			s.seq = seq
			fail(w, e.status, e.code, e.code, nil)
			return
		}
	}
	out := map[string]any{}
	s.idemEnd(ik, 200, out, "", input)
	writeJSON(w, 200, out)
}

func (s *Server) applyTreeOp(sp *space, b *branch, op treeOp) *opErr {
	files, dirs := s.listing(sp, b)
	valid := func(p string) *opErr {
		if pathkey.Validate(p) != nil || p == "/" {
			return &opErr{422, "invalid_path"}
		}
		if k := keyOf(p); k == "/.mirabase" || strings.HasPrefix(k, "/.mirabase/") {
			return &opErr{403, "reserved_path"}
		}
		return nil
	}
	switch op.Op {
	case "mkdir":
		if e := valid(op.Path); e != nil {
			return e
		}
		k := keyOf(op.Path)
		if files[k] != nil {
			return &opErr{409, "path_conflict"}
		}
		if !checkParents(files, op.Path) {
			return &opErr{409, "not_a_directory"}
		}
		if _, ok := dirs[k]; ok {
			return nil
		}
		if b == nil {
			sp.dirs[k] = op.Path
			return nil
		}
		s.writeBranchLocked(sp, b, op.Path, &bnode{Op: "put", Kind: "dir"})
		return nil
	case "delete":
		if e := valid(op.Path); e != nil {
			return e
		}
		k := keyOf(op.Path)
		if v := files[k]; v != nil {
			s.deleteOneLocked(sp, b, v.path)
			return nil
		}
		if _, isDir := dirs[k]; !isDir {
			return &opErr{404, "not_found"}
		}
		var sub []string
		for fk, v := range files {
			if withinKey(fk, k) {
				sub = append(sub, v.path)
			}
		}
		var subDirs []string
		for dk, p := range dirs {
			if dk != k && withinKey(dk, k) {
				subDirs = append(subDirs, p)
			}
		}
		if len(sub)+len(subDirs) > 0 && !op.Recursive {
			return &opErr{409, "directory_not_empty"}
		}
		if len(sub)+len(subDirs) > 200 {
			return &opErr{409, "subtree_too_large"}
		}
		for _, p := range sub {
			s.deleteOneLocked(sp, b, p)
		}
		subDirs = append(subDirs, dirs[k])
		for _, p := range subDirs {
			dk := keyOf(p)
			if b == nil {
				delete(sp.dirs, dk)
				continue
			}
			if _, onMain := sp.dirs[dk]; onMain {
				s.writeBranchLocked(sp, b, p, &bnode{Op: "delete", Kind: "dir"})
			} else {
				delete(b.nodes, dk)
			}
		}
		return nil
	case "move":
		if e := valid(op.From); e != nil {
			return e
		}
		if e := valid(op.To); e != nil {
			return e
		}
		fk, tk := keyOf(op.From), keyOf(op.To)
		v := files[fk]
		_, isDir := dirs[fk]
		if v == nil && !isDir {
			return &opErr{404, "not_found"}
		}
		if isDir && withinKey(tk, fk) && tk != fk {
			return &opErr{409, "move_into_descendant"}
		}
		if tk != fk {
			if _, occ := dirs[tk]; occ || files[tk] != nil {
				return &opErr{409, "path_conflict"}
			}
		}
		if !checkParents(files, op.To) {
			return &opErr{409, "not_a_directory"}
		}
		if b == nil {
			return &opErr{422, "fake_main_move_unsupported"}
		}
		type mv struct{ from *visible }
		var list []*visible
		if v != nil {
			list = append(list, v)
		} else {
			for k, c := range files {
				if withinKey(k, fk) {
					list = append(list, c)
				}
			}
		}
		if len(list) > 1000 {
			return &opErr{409, "subtree_too_large"}
		}
		sort.Slice(list, func(a, c int) bool { return list[a].path < list[c].path })
		var subDirs []string
		for dk, p := range dirs {
			if isDir && withinKey(dk, fk) {
				subDirs = append(subDirs, p)
			}
		}
		for _, c := range list {
			np := op.To + strings.TrimPrefix(c.path, op.From)
			s.deleteOneQuietLocked(sp, b, c.path)
			s.writeBranchLocked(sp, b, np, &bnode{Op: "put", Kind: c.kind, SHA: c.sha, Size: c.size, Mode: c.mode,
				Media: c.media, Target: c.target, ETag: c.etag})
			// Branch events have no move: delete the old path, create the new one.
			s.emitLocked(sp, b.id, "delete", "", c.path, "")
			s.emitLocked(sp, b.id, "create", "", np, unq(c.etag))
		}
		for _, p := range subDirs {
			np := op.To + strings.TrimPrefix(p, op.From)
			if _, onMain := sp.dirs[keyOf(p)]; onMain {
				s.writeBranchLocked(sp, b, p, &bnode{Op: "delete", Kind: "dir"})
			} else {
				delete(b.nodes, keyOf(p))
			}
			s.writeBranchLocked(sp, b, np, &bnode{Op: "put", Kind: "dir"})
		}
		return nil
	case "symlink":
		if b == nil {
			return &opErr{422, "branch_required"}
		}
		if e := valid(op.Path); e != nil {
			return e
		}
		k := keyOf(op.Path)
		if _, isDir := dirs[k]; isDir {
			return &opErr{409, "path_conflict"}
		}
		cur := files[k]
		etag := `"` + s.nextID("bv") + `"`
		s.writeBranchLocked(sp, b, op.Path, &bnode{Op: "put", Kind: "symlink", Target: op.Target, Mode: "755",
			Size: int64(len(op.Target)), ETag: etag})
		o := "create"
		if cur != nil {
			o = "update"
		}
		s.emitLocked(sp, b.id, o, "", op.Path, unq(etag))
		return nil
	case "chmod":
		if b == nil {
			return &opErr{422, "branch_required"}
		}
		k := keyOf(op.Path)
		v := files[k]
		if v == nil {
			return &opErr{404, "not_found"}
		}
		if v.kind != "file" {
			return nil
		}
		etag := `"` + s.nextID("bv") + `"`
		s.writeBranchLocked(sp, b, v.path, &bnode{Op: "put", Kind: "file", SHA: v.sha, Size: v.size, Mode: op.Mode, Media: v.media, ETag: etag})
		s.emitLocked(sp, b.id, "update", "", v.path, unq(etag))
		return nil
	}
	return &opErr{422, "unknown_op"}
}

// deleteOneQuietLocked is the first half of a move: it masks the source path without a delete event, so the only event
// is the move.
func (s *Server) deleteOneQuietLocked(sp *space, b *branch, p string) {
	k := keyOf(p)
	m, onMain := sp.files[k]
	if onMain && !m.deleted {
		s.writeBranchLocked(sp, b, p, &bnode{Op: "delete", Kind: "file"})
		return
	}
	delete(b.nodes, k)
}

func (s *Server) changes(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	spID, brID := r.PathValue("s"), q.Get("branch")
	limit := 100
	if l, err := strconv.Atoi(q.Get("limit")); err == nil && l > 0 && l <= 100 {
		limit = l
	}
	wait, _ := strconv.Atoi(q.Get("wait"))
	if wait > 30 {
		fail(w, 422, "invalid_wait", "wait", nil)
		return
	}
	s.mu.Lock()
	sp := s.spaceLocked(spID)
	b, ok := s.branchOf(w, sp, brID, false)
	if !ok {
		s.mu.Unlock()
		return
	}
	var after int64
	if c := q.Get("cursor"); c != "" {
		parts := strings.Split(c, ".")
		if len(parts) != 4 || parts[1] != spID || parts[2] != brID {
			s.mu.Unlock()
			fail(w, 422, "invalid_cursor", "cursor is for another feed", nil)
			return
		}
		after, _ = strconv.ParseInt(parts[3], 10, 64)
		if after < s.minSeq || (b != nil && after < b.resetSeq) {
			s.mu.Unlock()
			fail(w, 410, "cursor_expired", "cursor is older than the retained feed", nil)
			return
		}
	} else {
		after = s.seq
	}
	s.mu.Unlock()
	deadline := time.Now().Add(time.Duration(wait) * time.Second)
	waiting := false
	defer func() {
		if waiting {
			s.mu.Lock()
			s.waiters--
			s.mu.Unlock()
		}
	}()
	for {
		s.mu.Lock()
		if b != nil && after < b.resetSeq {
			s.mu.Unlock()
			fail(w, 410, "cursor_expired", "cursor is older than the branch's last rollback", nil)
			return
		}
		var data []map[string]any
		hasMore := false
		last := after
		for _, ev := range sp.events {
			if ev.Seq <= after {
				continue
			}
			// The branch view: its own events plus main's events not masked by the overlay.
			match := ev.Branch == brID
			if brID != "" && ev.Branch == "" {
				_, shadow := b.nodes[ev.Key]
				match = !shadow
			}
			if !match {
				last = ev.Seq
				continue
			}
			if len(data) == limit {
				hasMore = true
				break
			}
			m := map[string]any{"seq": ev.Seq, "op": ev.Op, "path": ev.Path}
			if brID != "" {
				m["source"] = "main"
				if ev.Branch != "" {
					m["source"] = "branch"
				}
			}
			if ev.Entry != "" {
				m["entry_id"] = ev.Entry
			}
			if ev.Version != "" {
				m["version_id"] = ev.Version
			}
			data = append(data, m)
			last = ev.Seq
		}
		head := s.seq
		ch := s.changed
		if len(data) > 0 || time.Now().After(deadline) || wait == 0 {
			if !hasMore {
				last = max(last, head)
			}
			if data == nil {
				data = []map[string]any{}
			}
			s.mu.Unlock()
			writeJSON(w, 200, map[string]any{"data": data, "cursor": cursorOf(spID, brID, last), "has_more": hasMore})
			return
		}
		if !waiting {
			if s.waiters >= 4*16 {
				s.mu.Unlock()
				fail(w, 429, "too_many_waiters", "too many waiters", nil)
				return
			}
			s.waiters++
			waiting = true
		}
		s.mu.Unlock()
		select {
		case <-ch:
		case <-time.After(time.Until(deadline)):
		case <-r.Context().Done():
			return
		}
	}
}

func (s *Server) stats(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	writeJSON(w, 200, map[string]any{"requests": s.requests, "bytes_out": s.bytesOut, "blobs": len(s.blobs)})
}

func (s *Server) setFault(w http.ResponseWriter, r *http.Request) {
	var f fault
	json.NewDecoder(r.Body).Decode(&f)
	s.mu.Lock()
	s.fault = &f
	s.mu.Unlock()
	writeJSON(w, 200, f)
}

// expireCursors expires every existing cursor, simulating the end of the 90-day retention.
func (s *Server) expireCursors(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	s.minSeq = s.seq
	s.mu.Unlock()
	w.WriteHeader(204)
}

func (s *Server) setMemory(w http.ResponseWriter, r *http.Request) {
	b, _ := io.ReadAll(r.Body)
	s.mu.Lock()
	s.memory = b
	s.mu.Unlock()
	w.WriteHeader(204)
}

// grep returns the number of stored objects containing the given bytes. Acceptance tests use it to prove .env never
// left the machine.
func (s *Server) grep(w http.ResponseWriter, r *http.Request) {
	needle := []byte(r.URL.Query().Get("q"))
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for _, b := range s.blobs {
		if bytes.Contains(b, needle) {
			n++
		}
	}
	writeJSON(w, 200, map[string]any{"objects": n})
}
