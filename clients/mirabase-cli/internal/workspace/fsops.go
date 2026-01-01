package workspace

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/journal"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/pathkey"
)

// Ignored content never enters the branch and is stored locally; its inode numbers are kept apart from remote nodes'.
const localInoBit = uint64(1) << 62

// Attr is the attributes of a path.
type Attr struct {
	Ino    uint64
	Kind   Kind
	Size   int64
	Mode   uint32
	MTime  time.Time
	Target string
}

func attrOf(n *Node) Attr {
	return Attr{Ino: n.Ino, Kind: n.Kind, Size: n.Size, Mode: n.Mode, MTime: n.MTime, Target: n.Target}
}

func attrOfInfo(fi os.FileInfo) Attr {
	a := Attr{Size: fi.Size(), MTime: fi.ModTime(), Mode: uint32(fi.Mode().Perm())}
	if st, ok := fi.Sys().(*syscall.Stat_t); ok {
		a.Ino = uint64(st.Ino) | localInoBit
	}
	switch {
	case fi.IsDir():
		a.Kind = KindDir
	case fi.Mode()&os.ModeSymlink != 0:
		a.Kind = KindSymlink
	}
	return a
}

// isLocal reports whether a path is stored locally rather than in the branch. .mirabase belongs to the server and is
// not subject to ignore rules.
func (w *Workspace) isLocal(p string) bool {
	if !w.cfg.LocalIgnored || p == "/" || w.isSystem(p) {
		return false
	}
	return w.ig.Load().Match(p, false, false)
}

func (w *Workspace) isSystem(p string) bool {
	first, _, _ := strings.Cut(strings.TrimPrefix(p, "/"), "/")
	return pathkey.Key(first) == ".mirabase"
}

func (w *Workspace) localPath(p string) string {
	return filepath.Join(w.localFS, filepath.FromSlash(p))
}

func (w *Workspace) writable(p string) error {
	if w.cfg.ReadOnly || w.isSystem(p) {
		return syscall.EROFS
	}
	if pathkey.Validate(p) != nil {
		return syscall.EINVAL
	}
	return nil
}

// Stat returns the attributes of p.
func (w *Workspace) Stat(ctx context.Context, p string) (Attr, error) {
	if w.isLocal(p) {
		fi, err := os.Lstat(w.localPath(p))
		if err != nil {
			return Attr{}, errnoOf(err)
		}
		return attrOfInfo(fi), nil
	}
	w.mu.Lock()
	n := w.lookupLocked(p)
	if n == nil {
		w.mu.Unlock()
		// A path another machine has just drained: an open goes through lookup first, so skipping this catch-up would
		// break close-to-open.
		w.revalidate(ctx)
		w.mu.Lock()
		if n = w.lookupLocked(p); n == nil {
			w.mu.Unlock()
			return Attr{}, syscall.ENOENT
		}
	}
	stale := n.metaStale
	a := attrOf(n)
	w.mu.Unlock()
	if stale {
		if err := w.fillMeta(ctx, n, p); err != nil {
			return a, err
		}
		w.mu.Lock()
		a = attrOf(n)
		w.mu.Unlock()
	}
	return a, nil
}

// fillMeta fetches with HEAD the metadata that the tree listing did not include.
func (w *Workspace) fillMeta(ctx context.Context, n *Node, p string) error {
	m, err := w.api.HeadFile(ctx, w.space, w.brch, p)
	if err != nil {
		return syscall.EIO
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	n.ETag, n.Size, n.metaStale = m.ETag, m.Size, false
	return nil
}

func errnoOf(err error) error {
	var e syscall.Errno
	if errors.As(err, &e) {
		return e
	}
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return syscall.ENOENT
	case errors.Is(err, fs.ErrExist):
		return syscall.EEXIST
	case errors.Is(err, fs.ErrPermission):
		return syscall.EACCES
	}
	return syscall.EIO
}

// ReadDir lists a directory, merging branch content with locally stored ignored content.
func (w *Workspace) ReadDir(p string) ([]DirEnt, error) {
	var out []DirEnt
	seen := map[string]bool{}
	if !w.isLocal(p) {
		w.mu.Lock()
		n := w.lookupLocked(p)
		if n == nil && !w.localExists(p) {
			w.mu.Unlock()
			return nil, syscall.ENOENT
		}
		if n != nil {
			if n.Kind != KindDir {
				w.mu.Unlock()
				return nil, syscall.ENOTDIR
			}
			for _, k := range n.kids {
				out = append(out, DirEnt{Name: k.name, Kind: k.Kind, Ino: k.Ino})
				seen[k.name] = true
			}
		}
		w.mu.Unlock()
	}
	ents, err := os.ReadDir(w.localPath(p))
	if err == nil {
		for _, e := range ents {
			if seen[e.Name()] {
				continue
			}
			child := pathkey.Join(p, e.Name())
			if !w.isLocal(child) {
				// Parent directories of ignored content also exist locally; only what is actually ignored is listed.
				continue
			}
			fi, err := e.Info()
			if err != nil {
				continue
			}
			a := attrOfInfo(fi)
			out = append(out, DirEnt{Name: e.Name(), Kind: a.Kind, Ino: a.Ino})
		}
	}
	sortEnts(out)
	return out, nil
}

func (w *Workspace) localExists(p string) bool {
	_, err := os.Lstat(w.localPath(p))
	return err == nil
}

func (w *Workspace) localParent(p string) error {
	return os.MkdirAll(filepath.Dir(w.localPath(p)), 0o700)
}

func (w *Workspace) dirLocked(p string) (*Node, error) {
	n := w.lookupLocked(p)
	if n == nil {
		return nil, syscall.ENOENT
	}
	if n.Kind != KindDir {
		return nil, syscall.ENOTDIR
	}
	return n, nil
}

// Mkdir creates a directory.
func (w *Workspace) Mkdir(p string) error {
	if err := w.writable(p); err != nil {
		return err
	}
	if w.isLocal(p) {
		if err := w.localParent(p); err != nil {
			return errnoOf(err)
		}
		return errnoOf2(os.Mkdir(w.localPath(p), 0o755))
	}
	dir, _ := pathkey.Split(p)
	w.mu.Lock()
	defer w.mu.Unlock()
	if _, err := w.dirLocked(dir); err != nil {
		return err
	}
	if w.lookupLocked(p) != nil {
		return syscall.EEXIST
	}
	return w.enqueueLocked(&journal.Op{Kind: journal.OpMkdir, Path: p, Created: true})
}

func errnoOf2(err error) error {
	if err == nil {
		return nil
	}
	return errnoOf(err)
}

// Rmdir removes an empty directory.
func (w *Workspace) Rmdir(p string) error {
	if err := w.writable(p); err != nil {
		return err
	}
	if w.isLocal(p) {
		return errnoOf2(syscall.Rmdir(w.localPath(p)))
	}
	if ents, err := os.ReadDir(w.localPath(p)); err == nil && len(ents) > 0 {
		return syscall.ENOTEMPTY
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	n, err := w.dirLocked(p)
	if err != nil {
		return err
	}
	if len(n.kids) > 0 {
		return syscall.ENOTEMPTY
	}
	os.Remove(w.localPath(p))
	return w.deleteNodeLocked(n, p)
}

func (w *Workspace) deleteNodeLocked(n *Node, p string) error {
	if !n.Remote && !w.pendingLocked(p) {
		// Never reached the server or the queue: a new file deleted while still being written.
		w.removeLocked(n)
		return nil
	}
	return w.enqueueLocked(&journal.Op{Kind: journal.OpDelete, Path: p})
}

// Unlink removes a file or symlink.
func (w *Workspace) Unlink(p string) error {
	if err := w.writable(p); err != nil {
		return err
	}
	if w.isLocal(p) {
		return errnoOf2(os.Remove(w.localPath(p)))
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	n := w.lookupLocked(p)
	if n == nil {
		return syscall.ENOENT
	}
	if n.Kind == KindDir {
		return syscall.EISDIR
	}
	return w.deleteNodeLocked(n, p)
}

// Symlink creates a symlink.
func (w *Workspace) Symlink(target, p string) error {
	if err := w.writable(p); err != nil {
		return err
	}
	if w.isLocal(p) {
		if err := w.localParent(p); err != nil {
			return errnoOf(err)
		}
		return errnoOf2(os.Symlink(target, w.localPath(p)))
	}
	dir, _ := pathkey.Split(p)
	w.mu.Lock()
	defer w.mu.Unlock()
	if _, err := w.dirLocked(dir); err != nil {
		return err
	}
	if w.lookupLocked(p) != nil {
		return syscall.EEXIST
	}
	return w.enqueueLocked(&journal.Op{Kind: journal.OpSymlink, Path: p, Target: target, Created: true})
}

// Readlink returns a symlink's target.
func (w *Workspace) Readlink(p string) (string, error) {
	if w.isLocal(p) {
		s, err := os.Readlink(w.localPath(p))
		return s, errnoOf2(err)
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	n := w.lookupLocked(p)
	if n == nil {
		return "", syscall.ENOENT
	}
	if n.Kind != KindSymlink {
		return "", syscall.EINVAL
	}
	return n.Target, nil
}

// Chmod stores only the executable bit.
func (w *Workspace) Chmod(p string, mode uint32) error {
	if w.cfg.ReadOnly || w.isSystem(p) {
		return syscall.EROFS
	}
	if w.isLocal(p) {
		return errnoOf2(os.Chmod(w.localPath(p), os.FileMode(mode&0o7777)))
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	n := w.lookupLocked(p)
	if n == nil {
		return syscall.ENOENT
	}
	if n.Kind != KindFile {
		return nil
	}
	m := normMode(mode)
	if m == n.Mode {
		return nil
	}
	if n.dirty && !n.Remote && !w.pendingLocked(p) {
		n.Mode = m
		return nil
	}
	return w.enqueueLocked(&journal.Op{Kind: journal.OpChmod, Path: p, Mode: m})
}

// Utimes changes only what is shown locally; modification time is not branch data.
func (w *Workspace) Utimes(p string, mtime time.Time) error {
	if w.isLocal(p) {
		return errnoOf2(os.Chtimes(w.localPath(p), mtime, mtime))
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if n := w.lookupLocked(p); n != nil {
		n.MTime = mtime
		return nil
	}
	return syscall.ENOENT
}

// Truncate truncates a file that is not open.
func (w *Workspace) Truncate(ctx context.Context, p string, size int64) error {
	if w.isLocal(p) {
		if w.cfg.ReadOnly {
			return syscall.EROFS
		}
		return errnoOf2(os.Truncate(w.localPath(p), size))
	}
	f, err := w.Open(ctx, p, os.O_WRONLY)
	if err != nil {
		return err
	}
	defer f.Close()
	if err := f.Truncate(ctx, size); err != nil {
		return err
	}
	return f.Flush()
}

// Rename renames or moves a path. Replacement follows rename(2).
func (w *Workspace) Rename(ctx context.Context, from, to string, noReplace bool) error {
	if err := w.writable(from); err != nil {
		return err
	}
	if err := w.writable(to); err != nil {
		return err
	}
	fl, tl := w.isLocal(from), w.isLocal(to)
	switch {
	case fl && tl:
		if noReplace && w.localExists(to) {
			return syscall.EEXIST
		}
		if err := w.localParent(to); err != nil {
			return errnoOf(err)
		}
		return errnoOf2(os.Rename(w.localPath(from), w.localPath(to)))
	case fl:
		return w.renameLocalToBranch(ctx, from, to, noReplace)
	case tl:
		return w.renameBranchToLocal(ctx, from, to, noReplace)
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	n := w.lookupLocked(from)
	if n == nil {
		return syscall.ENOENT
	}
	toDir, _ := pathkey.Split(to)
	if _, err := w.dirLocked(toDir); err != nil {
		return err
	}
	if from == to {
		return nil
	}
	if n.Kind == KindDir && pathkey.Within(to, from) {
		return syscall.EINVAL
	}
	t := w.lookupLocked(to)
	if t == n {
		t = nil // case-only rename
	}
	if t != nil {
		if noReplace {
			return syscall.EEXIST
		}
		switch {
		case t.Kind == KindDir && n.Kind != KindDir:
			return syscall.EISDIR
		case t.Kind != KindDir && n.Kind == KindDir:
			return syscall.ENOTDIR
		case t.Kind == KindDir && len(t.kids) > 0:
			return syscall.ENOTEMPTY
		}
	}
	// A new file still open and not yet closed exists neither on the server nor in the queue: the rename changes memory
	// only, and close writes to the new path.
	if n.Kind == KindFile && !n.Remote && !w.pendingLocked(from) {
		if t != nil {
			if t.Remote || w.pendingLocked(to) {
				if err := w.enqueueLocked(&journal.Op{Kind: journal.OpDelete, Path: to}); err != nil {
					return err
				}
			} else {
				w.removeLocked(t)
			}
		}
		parent := w.lookupLocked(toDir)
		_, name := pathkey.Split(to)
		detach(n)
		attach(parent, n, name)
		return nil
	}
	op := &journal.Op{Kind: journal.OpRename, Path: from, To: to, Replace: t != nil}
	if err := w.enqueueLocked(op); err != nil {
		return err
	}
	// Locally stored ignored content under the directory moves with it.
	if n.Kind == KindDir && w.cfg.LocalIgnored && w.localExists(from) {
		if err := w.localParent(to); err == nil {
			os.Rename(w.localPath(from), w.localPath(to))
		}
	}
	return nil
}

// renameLocalToBranch moves an ignored path to a regular one: the content enters the branch.
func (w *Workspace) renameLocalToBranch(ctx context.Context, from, to string, noReplace bool) error {
	root := w.localPath(from)
	if noReplace {
		w.mu.Lock()
		exists := w.lookupLocked(to) != nil
		w.mu.Unlock()
		if exists {
			return syscall.EEXIST
		}
	}
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(root, p)
		dst := to
		if rel != "." {
			dst = to + "/" + filepath.ToSlash(rel)
		}
		switch {
		case d.IsDir():
			err := w.Mkdir(dst)
			if errors.Is(err, syscall.EEXIST) {
				return nil
			}
			return err
		case d.Type()&os.ModeSymlink != 0:
			t, err := os.Readlink(p)
			if err != nil {
				return err
			}
			w.Unlink(dst)
			return w.Symlink(t, dst)
		}
		fi, err := d.Info()
		if err != nil {
			return err
		}
		return w.PutFromFile(dst, p, uint32(fi.Mode().Perm()))
	})
	if err != nil {
		return errnoOf(err)
	}
	return errnoOf2(os.RemoveAll(root))
}

// renameBranchToLocal moves a regular path to an ignored one: the content leaves the branch.
func (w *Workspace) renameBranchToLocal(ctx context.Context, from, to string, noReplace bool) error {
	if noReplace && w.localExists(to) {
		return syscall.EEXIST
	}
	type item struct {
		n   *Node
		dst string
	}
	var items []item
	w.mu.Lock()
	root := w.lookupLocked(from)
	if root == nil {
		w.mu.Unlock()
		return syscall.ENOENT
	}
	var walk func(n *Node, dst string)
	walk = func(n *Node, dst string) {
		items = append(items, item{n, dst})
		for _, k := range n.kids {
			walk(k, dst+"/"+k.name)
		}
	}
	walk(root, w.localPath(to))
	w.mu.Unlock()
	for _, it := range items {
		if err := os.MkdirAll(filepath.Dir(it.dst), 0o700); err != nil {
			return errnoOf(err)
		}
		switch it.n.Kind {
		case KindDir:
			if err := os.MkdirAll(it.dst, 0o755); err != nil {
				return errnoOf(err)
			}
		case KindSymlink:
			os.Remove(it.dst)
			if err := os.Symlink(it.n.Target, it.dst); err != nil {
				return errnoOf(err)
			}
		default:
			if err := w.exportNode(ctx, it.n, it.dst); err != nil {
				return err
			}
		}
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if !root.Remote && !w.pendingLocked(from) {
		w.removeLocked(root)
		return nil
	}
	return w.enqueueLocked(&journal.Op{Kind: journal.OpDelete, Path: from, Recursive: root.Kind == KindDir})
}

func (w *Workspace) exportNode(ctx context.Context, n *Node, dst string) error {
	f := &File{w: w, n: n}
	f.snapshot()
	src, err := f.wholeObject(ctx)
	if err != nil {
		return err
	}
	defer src.Close()
	w.mu.Lock()
	mode := n.Mode
	w.mu.Unlock()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, os.FileMode(mode))
	if err != nil {
		return errnoOf(err)
	}
	defer out.Close()
	if _, err := io.Copy(out, src); err != nil {
		return syscall.EIO
	}
	return nil
}

// PutFromFile stores a local file in the cache and queues its upload. Used by sync.
func (w *Workspace) PutFromFile(p, src string, mode uint32) error {
	if err := w.writable(p); err != nil {
		return err
	}
	f, err := os.Open(src)
	if err != nil {
		return err
	}
	defer f.Close()
	sha, size, err := w.store.Ingest(f, true)
	if err != nil {
		return err
	}
	dir, _ := pathkey.Split(p)
	w.mu.Lock()
	defer w.mu.Unlock()
	w.ensureDirLocked(dir)
	created := true
	if n := w.lookupLocked(p); n != nil {
		if n.Kind == KindFile && n.SHA == sha && n.Mode == normMode(mode) {
			return nil
		}
		created = !n.Remote
	}
	return w.enqueueLocked(&journal.Op{
		Kind: journal.OpPut, Path: p, SHA256: sha, Size: size, Mode: normMode(mode), Created: created,
	})
}

// RemovePath deletes a path and everything under it. Used by sync.
func (w *Workspace) RemovePath(p string) error {
	if err := w.writable(p); err != nil {
		return err
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	n := w.lookupLocked(p)
	if n == nil {
		return nil
	}
	if !n.Remote && !w.pendingLocked(p) {
		w.removeLocked(n)
		return nil
	}
	return w.enqueueLocked(&journal.Op{Kind: journal.OpDelete, Path: p, Recursive: n.Kind == KindDir})
}

// NodeInfo is a snapshot of one tree node, for sync.
type NodeInfo struct {
	Path   string
	Kind   Kind
	Size   int64
	Mode   uint32
	ETag   string
	SHA    string
	Target string
}

// Snapshot returns every node.
func (w *Workspace) Snapshot() []NodeInfo {
	w.mu.Lock()
	defer w.mu.Unlock()
	var out []NodeInfo
	var walk func(n *Node)
	walk = func(n *Node) {
		for _, k := range n.kids {
			if k.virtual {
				continue
			}
			out = append(out, nodeInfo(k))
			if k.Kind == KindDir {
				walk(k)
			}
		}
	}
	walk(w.root)
	return out
}

func nodeInfo(n *Node) NodeInfo {
	return NodeInfo{Path: n.path(), Kind: n.Kind, Size: n.Size, Mode: n.Mode, ETag: n.ETag, SHA: n.SHA, Target: n.Target}
}

// Info returns the snapshot of one path.
func (w *Workspace) Info(p string) (NodeInfo, bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	n := w.lookupLocked(p)
	if n == nil {
		return NodeInfo{}, false
	}
	return nodeInfo(n), true
}

// Pending reports whether the path has writes not yet uploaded.
func (w *Workspace) Pending(p string) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.pendingLocked(p)
}

// ExportTo writes a file's content to a local path. Used by sync's pull.
func (w *Workspace) ExportTo(ctx context.Context, p, dst string) (string, error) {
	w.mu.Lock()
	n := w.lookupLocked(p)
	w.mu.Unlock()
	if n == nil {
		return "", syscall.ENOENT
	}
	if err := w.exportNode(ctx, n, dst); err != nil {
		return "", err
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	return n.SHA, nil
}
