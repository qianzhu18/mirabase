// Package syncer implements mirabase sync: a synchronised directory for hosts without FUSE.
//
// It is another front end of workspace, not a second implementation: local changes found by scanning go through the
// same journal and uploader, and remote changes arrive on the same change feed. The manifest records how each path
// looked at the last sync, which is how a local change is told apart from a remote one.
package syncer

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/fsnotify/fsnotify"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/ignore"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/logx"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/pathkey"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/workspace"
)

const tmpPrefix = ".mirabase.tmp."

type entry struct {
	Kind   string `json:"kind"`
	Size   int64  `json:"size,omitempty"`
	MTime  int64  `json:"mtime_ns,omitempty"`
	SHA    string `json:"sha256,omitempty"`
	ETag   string `json:"etag,omitempty"`
	Mode   uint32 `json:"mode,omitempty"`
	Target string `json:"target,omitempty"`
}

// Syncer runs one synchronised directory.
type Syncer struct {
	w        *workspace.Workspace
	dir      string
	stateDir string

	mu       sync.Mutex // serialises scan and pull
	manifest map[string]*entry

	remoteMu sync.Mutex
	remote   map[string]bool
	full     bool
	wake     chan struct{}

	ignoreText string
	watcher    *fsnotify.Watcher
}

// New builds a Syncer and installs its callbacks on w. Call it before Workspace.Start.
func New(w *workspace.Workspace, dir, stateDir string) *Syncer {
	s := &Syncer{w: w, dir: dir, stateDir: stateDir, manifest: map[string]*entry{},
		remote: map[string]bool{}, wake: make(chan struct{}, 1)}
	if b, err := os.ReadFile(s.manifestPath()); err == nil {
		_ = json.Unmarshal(b, &s.manifest)
	}
	w.OnRemoteChange = func(p string) {
		s.remoteMu.Lock()
		s.remote[p] = true
		s.remoteMu.Unlock()
		s.poke()
	}
	w.OnRefresh = func() {
		s.remoteMu.Lock()
		s.full = true
		s.remoteMu.Unlock()
		s.poke()
	}
	w.BeforeDrain = func(ctx context.Context) {
		if err := s.Cycle(ctx); err != nil {
			logx.Printf("scan before drain failed: %v", err)
		}
	}
	s.reloadIgnore()
	return s
}

func (s *Syncer) poke() {
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

func (s *Syncer) manifestPath() string { return filepath.Join(s.stateDir, "sync-manifest.json") }

func (s *Syncer) saveManifest() {
	b, err := json.Marshal(s.manifest)
	if err != nil {
		return
	}
	tmp := s.manifestPath() + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err == nil {
		os.Rename(tmp, s.manifestPath())
	}
}

func (s *Syncer) reloadIgnore() {
	b, _ := os.ReadFile(filepath.Join(s.dir, ignore.FileName))
	if t := string(b); t != s.ignoreText || t == "" {
		s.ignoreText = t
		s.w.LoadIgnore(t)
	}
}

func (s *Syncer) abs(p string) string { return filepath.Join(s.dir, filepath.FromSlash(p)) }

// Cycle pulls, then scans. Pull comes first: otherwise a file just pulled would be taken for a local change.
func (s *Syncer) Cycle(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.reloadIgnore()
	if err := s.pullLocked(ctx); err != nil {
		return err
	}
	if err := s.scanLocked(ctx); err != nil {
		return err
	}
	s.saveManifest()
	return nil
}

func hashFile(p string) (string, error) {
	f, err := os.Open(p)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// localChanged reports whether the local path differs from its manifest entry.
func (s *Syncer) localChanged(p string, e *entry) bool {
	fi, err := os.Lstat(s.abs(p))
	if e == nil {
		return err == nil
	}
	if err != nil {
		return true
	}
	switch e.Kind {
	case "file":
		if !fi.Mode().IsRegular() {
			return true
		}
		if fi.Size() != e.Size || fi.ModTime().UnixNano() != e.MTime {
			if sum, err := hashFile(s.abs(p)); err == nil && sum == e.SHA {
				return false
			}
			return true
		}
		return false
	case "symlink":
		t, err := os.Readlink(s.abs(p))
		return err != nil || t != e.Target
	}
	return !fi.IsDir()
}

// pullLocked writes the remote state into the directory. Paths with unpushed local changes are left alone, unless the
// server's file changed too: then keepBoth keeps both versions.
func (s *Syncer) pullLocked(ctx context.Context) error {
	s.remoteMu.Lock()
	s.remote, s.full = map[string]bool{}, false
	s.remoteMu.Unlock()
	nodes := s.w.Snapshot()
	sort.Slice(nodes, func(a, b int) bool { return nodes[a].Path < nodes[b].Path })
	seen := map[string]bool{}
	var firstErr error
	for i := range nodes {
		n := &nodes[i]
		seen[n.Path] = true
		if s.w.Ignored(n.Path, n.Kind == workspace.KindDir, true) || s.w.Pending(n.Path) {
			continue
		}
		e := s.manifest[n.Path]
		if e != nil && s.localChanged(n.Path, e) {
			if n.Kind == workspace.KindFile && e.Kind == "file" && s.remoteChanged(n, e) {
				if err := s.keepBoth(ctx, n); err != nil {
					logx.Printf("conflict on %s not resolved: %v", n.Path, err)
					if firstErr == nil {
						firstErr = err
					}
				}
			}
			continue
		}
		switch n.Kind {
		case workspace.KindDir:
			if e == nil {
				if err := os.MkdirAll(s.abs(n.Path), 0o755); err != nil {
					return err
				}
				s.manifest[n.Path] = &entry{Kind: "dir"}
			}
		case workspace.KindSymlink:
			if e != nil && e.Kind == "symlink" && e.Target == n.Target {
				continue
			}
			os.MkdirAll(filepath.Dir(s.abs(n.Path)), 0o755)
			os.Remove(s.abs(n.Path))
			if err := os.Symlink(n.Target, s.abs(n.Path)); err != nil {
				return err
			}
			s.manifest[n.Path] = &entry{Kind: "symlink", Target: n.Target}
		default:
			if e != nil && e.Kind == "file" && n.ETag != "" && e.ETag == n.ETag {
				if fileMode(s.abs(n.Path)) != n.Mode {
					os.Chmod(s.abs(n.Path), os.FileMode(n.Mode))
					s.record(n.Path, n)
				}
				continue
			}
			if e != nil && e.Kind == "file" && n.SHA != "" && e.SHA == n.SHA {
				// Same content with a new ETag, typically our own upload. Do not rewrite the file: download-and-rename
				// could overwrite a local change in progress.
				e.ETag = n.ETag
				if fileMode(s.abs(n.Path)) != n.Mode {
					os.Chmod(s.abs(n.Path), os.FileMode(n.Mode))
					s.record(n.Path, n)
				}
				continue
			}
			if e == nil {
				// A local file the manifest does not know: adopt it when the content matches, otherwise push it as a
				// local change.
				if _, err := os.Lstat(s.abs(n.Path)); err == nil {
					if sum, err := hashFile(s.abs(n.Path)); err == nil && n.SHA != "" && sum == n.SHA {
						s.record(n.Path, n)
					}
					continue
				}
			}
			if err := s.materialize(ctx, n); err != nil {
				logx.Printf("pull failed: %s: %v", n.Path, err)
				if firstErr == nil {
					firstErr = err
				}
			}
		}
	}
	// Remove paths deleted remotely and untouched locally, deepest first.
	var gone []string
	for p := range s.manifest {
		if !seen[p] {
			gone = append(gone, p)
		}
	}
	sort.Slice(gone, func(a, b int) bool { return len(gone[a]) > len(gone[b]) })
	for _, p := range gone {
		e := s.manifest[p]
		if s.w.Pending(p) {
			continue
		}
		if s.localChanged(p, e) {
			if _, err := os.Lstat(s.abs(p)); errors.Is(err, os.ErrNotExist) {
				delete(s.manifest, p)
			}
			continue
		}
		if err := os.Remove(s.abs(p)); err != nil && !errors.Is(err, os.ErrNotExist) {
			// The directory still holds ignored content, so it stays.
			continue
		}
		delete(s.manifest, p)
	}
	return firstErr
}

// remoteChanged reports whether the server's file is no longer the one the manifest recorded at the last sync, and the
// change was not made here.
func (s *Syncer) remoteChanged(n *workspace.NodeInfo, e *entry) bool {
	if n.ETag == "" || n.ETag == e.ETag {
		return false
	}
	if n.SHA != "" && n.SHA == e.SHA {
		return false
	}
	return !s.w.OwnWrite(n.Path, n.ETag)
}

// keepBoth resolves a file changed both here and on the server without losing either side: the local file moves to a
// conflict copy next to it, which the scan then uploads as a new file, and the server's version is written at the
// path. A file deleted here but changed on the server comes back with the server's version.
func (s *Syncer) keepBoth(ctx context.Context, n *workspace.NodeInfo) error {
	local := s.abs(n.Path)
	fi, err := os.Lstat(local)
	if errors.Is(err, os.ErrNotExist) {
		logx.Printf("%s was deleted here but changed on the server; restored the server's version", n.Path)
		delete(s.manifest, n.Path)
		return s.materialize(ctx, n)
	}
	if err != nil {
		return err
	}
	if !fi.Mode().IsRegular() {
		return nil
	}
	if sum, err := hashFile(local); err == nil && n.SHA != "" && sum == n.SHA {
		s.record(n.Path, n)
		return nil
	}
	cp := s.conflictCopy(n.Path, time.Now())
	if err := os.Rename(local, s.abs(cp)); err != nil {
		return err
	}
	// Until the server's version is written, the path must not look deleted to the scan.
	delete(s.manifest, n.Path)
	logx.Printf("conflict: %s changed here and on the server; kept the server's version at %s and yours at %s", n.Path, n.Path, cp)
	if err := s.w.RecordConflict(n.Path, cp); err != nil {
		logx.Printf("writing the conflict report failed: %v", err)
	}
	return s.materialize(ctx, n)
}

// conflictCopy names the copy that keeps the local side of a conflict: "notes.md"
// in the same directory, with a number added when that name is taken.
func (s *Syncer) conflictCopy(p string, at time.Time) string {
	dir, base := path.Split(p)
	ext := path.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	if stem == "" { // .bashrc
		stem, ext = base, ""
	}
	host, _ := os.Hostname()
	host = strings.TrimSuffix(host, ".local")
	host = strings.Map(func(r rune) rune {
		if r == '/' || r == '\\' || r < ' ' {
			return '-'
		}
		return r
	}, host)
	label := "conflict " + at.Format("2006-01-02 150405")
	if host != "" {
		label = "conflict " + host + " " + at.Format("2006-01-02 150405")
	}
	for i := 1; ; i++ {
		name := fmt.Sprintf("%s (%s)%s", stem, label, ext)
		if i > 1 {
			name = fmt.Sprintf("%s (%s %d)%s", stem, label, i, ext)
		}
		cp := dir + name
		if _, err := os.Lstat(s.abs(cp)); errors.Is(err, os.ErrNotExist) {
			if _, taken := s.manifest[cp]; !taken {
				return cp
			}
		}
	}
}

func fileMode(p string) uint32 {
	fi, err := os.Lstat(p)
	if err != nil {
		return 0
	}
	if fi.Mode()&0o111 != 0 {
		return 0o755
	}
	return 0o644
}

func (s *Syncer) record(p string, n *workspace.NodeInfo) {
	fi, err := os.Lstat(s.abs(p))
	if err != nil {
		return
	}
	cur, _ := s.w.Info(p)
	sum, err := hashFile(s.abs(p))
	if err != nil {
		return
	}
	s.manifest[p] = &entry{Kind: "file", Size: fi.Size(), MTime: fi.ModTime().UnixNano(), SHA: sum, ETag: cur.ETag, Mode: n.Mode}
}

// materialize downloads to a temporary file in the same directory and renames it, so readers never see a partial file.
func (s *Syncer) materialize(ctx context.Context, n *workspace.NodeInfo) error {
	dst := s.abs(n.Path)
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}
	tmp := filepath.Join(filepath.Dir(dst), fmt.Sprintf("%s%d", tmpPrefix, time.Now().UnixNano()))
	defer os.Remove(tmp)
	if _, err := s.w.ExportTo(ctx, n.Path, tmp); err != nil {
		return err
	}
	if err := os.Chmod(tmp, os.FileMode(n.Mode)); err != nil {
		return err
	}
	if fi, err := os.Lstat(dst); err == nil && fi.IsDir() {
		os.RemoveAll(dst)
	}
	if err := os.Rename(tmp, dst); err != nil {
		return err
	}
	s.record(n.Path, n)
	return nil
}

// scanLocked finds local changes and uploads them through the journal.
func (s *Syncer) scanLocked(ctx context.Context) error {
	seen := map[string]bool{}
	err := filepath.WalkDir(s.dir, func(abs string, d fs.DirEntry, err error) error {
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil
			}
			return err
		}
		if abs == s.dir {
			return nil
		}
		rel, _ := filepath.Rel(s.dir, abs)
		p := "/" + filepath.ToSlash(rel)
		if isSystem(p) {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if strings.HasPrefix(d.Name(), tmpPrefix) {
			return nil
		}
		if s.w.Ignored(p, d.IsDir(), true) {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if pathkey.Validate(p) != nil {
			logx.Printf("skipping a path the server does not accept: %s", p)
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		seen[p] = true
		return s.scanOne(p, abs, d)
	})
	if err != nil {
		return err
	}
	var gone []string
	for p := range s.manifest {
		if !seen[p] && !s.w.Ignored(p, s.manifest[p].Kind == "dir", true) {
			gone = append(gone, p)
		}
	}
	// Delete deepest first, one request each: a request removes at most 200 nodes, and a recursive directory delete
	// would fail with subtree_too_large.
	sort.Slice(gone, func(a, b int) bool { return gone[a] > gone[b] })
	for _, p := range gone {
		if _, err := os.Lstat(s.abs(p)); err == nil {
			continue
		}
		if err := s.w.RemovePath(p); err != nil {
			return err
		}
		delete(s.manifest, p)
	}
	return nil
}

func isSystem(p string) bool {
	first, _, _ := strings.Cut(strings.TrimPrefix(p, "/"), "/")
	return pathkey.Key(first) == ".mirabase"
}

func (s *Syncer) scanOne(p, abs string, d fs.DirEntry) error {
	e := s.manifest[p]
	switch {
	case d.IsDir():
		if e == nil || e.Kind != "dir" {
			if _, ok := s.w.Info(p); !ok {
				if err := s.w.Mkdir(p); err != nil {
					return fmt.Errorf("mkdir %s: %w", p, err)
				}
			}
			s.manifest[p] = &entry{Kind: "dir"}
		}
	case d.Type()&os.ModeSymlink != 0:
		t, err := os.Readlink(abs)
		if err != nil {
			return err
		}
		if e != nil && e.Kind == "symlink" && e.Target == t {
			return nil
		}
		if n, ok := s.w.Info(p); ok && n.Kind == workspace.KindSymlink && n.Target == t {
			s.manifest[p] = &entry{Kind: "symlink", Target: t}
			return nil
		}
		s.w.RemovePath(p)
		if err := s.w.Symlink(t, p); err != nil {
			return fmt.Errorf("symlink %s: %w", p, err)
		}
		s.manifest[p] = &entry{Kind: "symlink", Target: t}
	case d.Type().IsRegular():
		fi, err := d.Info()
		if err != nil {
			return nil
		}
		mode := uint32(0o644)
		if fi.Mode()&0o111 != 0 {
			mode = 0o755
		}
		if e != nil && e.Kind == "file" && e.Size == fi.Size() && e.MTime == fi.ModTime().UnixNano() &&
			e.Mode == mode && time.Since(fi.ModTime()) > 2*time.Second {
			return nil
		}
		sum, err := hashFile(abs)
		if err != nil {
			return nil
		}
		if e != nil && e.Kind == "file" && e.SHA == sum && e.Mode == mode {
			e.Size, e.MTime = fi.Size(), fi.ModTime().UnixNano()
			return nil
		}
		// The file is read again when it is journalled; the sha is that of the content written to the object.
		if err := s.w.PutFromFile(p, abs, mode); err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil
			}
			return fmt.Errorf("put %s: %w", p, err)
		}
		cur, _ := s.w.Info(p)
		s.manifest[p] = &entry{Kind: "file", Size: fi.Size(), MTime: fi.ModTime().UnixNano(), SHA: sum, ETag: cur.ETag, Mode: mode}
	}
	return nil
}

// WriteMemory writes the read-only memory to .mirabase/memory/MEMORY.md. A local edit is overwritten, with a notice.
func (s *Syncer) WriteMemory(ctx context.Context) {
	p := s.abs(workspace.MemoryPath)
	want := s.w.MemoryBytes(ctx)
	have, err := os.ReadFile(p)
	if err == nil && string(have) == string(want) {
		return
	}
	if err == nil {
		logx.Printf("%s is a read-only view; local changes are not uploaded", workspace.MemoryPath)
	}
	os.MkdirAll(filepath.Dir(p), 0o755)
	os.Chmod(p, 0o644)
	os.Remove(p)
	if err := os.WriteFile(p, want, 0o444); err != nil {
		logx.Printf("writing MEMORY.md failed: %v", err)
	}
}

func (s *Syncer) watchDirs() {
	if s.watcher == nil {
		return
	}
	filepath.WalkDir(s.dir, func(abs string, d fs.DirEntry, err error) error {
		if err != nil || !d.IsDir() {
			return nil
		}
		rel, _ := filepath.Rel(s.dir, abs)
		if rel != "." {
			p := "/" + filepath.ToSlash(rel)
			if isSystem(p) || s.w.Ignored(p, true, true) {
				return filepath.SkipDir
			}
		}
		s.watcher.Add(abs)
		return nil
	})
}

// Run watches local changes and applies remote ones until ctx is cancelled. Without inotify it scans on a timer.
func (s *Syncer) Run(ctx context.Context) error {
	if wt, err := fsnotify.NewWatcher(); err == nil {
		s.watcher = wt
		defer wt.Close()
		s.watchDirs()
	} else {
		logx.Printf("file watching is unavailable, scanning every 2 seconds instead: %v", err)
	}
	var events <-chan fsnotify.Event
	if s.watcher != nil {
		events = s.watcher.Events
	}
	tick := time.NewTicker(2 * time.Second)
	defer tick.Stop()
	memTick := time.NewTicker(time.Minute)
	defer memTick.Stop()
	var debounce <-chan time.Time
	s.WriteMemory(ctx)
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-events:
			if debounce == nil {
				debounce = time.After(200 * time.Millisecond)
			}
			continue
		case <-debounce:
			debounce = nil
		case <-tick.C:
		case <-s.wake:
		case <-memTick.C:
			s.WriteMemory(ctx)
		}
		if err := s.Cycle(ctx); err != nil && !errors.Is(err, context.Canceled) {
			logx.Printf("sync cycle failed: %v", err)
		}
		s.watchDirs()
	}
}
