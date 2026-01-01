package workspace

import (
	"context"
	"errors"
	"io"
	"math"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/cache"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/ignore"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/journal"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/logx"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/pathkey"
)

// staging is a file being written. On close or fsync it is stored as an object and journalled.
type staging struct {
	f    *os.File
	path string
}

// File is an open file. A read handle is pinned to the version current at open, the other half of close-to-open: if
// another writer publishes a new version mid-read, this handle keeps reading the old one and the next open sees the new
// one.
type File struct {
	w  *Workspace
	n  *Node
	lf *os.File // locally stored ignored content

	writable bool
	memory   []byte

	mu       sync.Mutex
	sha      string
	etag     string
	size     int64
	localGen uint64
	path     string
	obj      *os.File
	objSHA   string
	part     *cache.Partial
	closed   bool
}

func (w *Workspace) newStaging(n *Node) (*staging, error) {
	f, err := os.CreateTemp(w.stage, "s-*")
	if err != nil {
		return nil, err
	}
	// The path is recorded alongside so that after a crash the user can be told which file this was.
	os.WriteFile(f.Name()+".path", []byte(n.path()), 0o600)
	return &staging{f: f, path: f.Name()}, nil
}

func (s *staging) drop() {
	s.f.Close()
	os.Remove(s.path)
	os.Remove(s.path + ".path")
}

// localFlags clears O_APPEND. Under FUSE the kernel computes the append offset and passes it in, and Go's WriteAt
// rejects files opened with O_APPEND; keeping the flag makes git's reflog writes fail with EIO.
func localFlags(flags int) int { return flags &^ os.O_APPEND }

// Create creates a file. flags carries the open flags, including O_EXCL.
func (w *Workspace) Create(ctx context.Context, p string, mode uint32, flags int) (*File, error) {
	if err := w.writable(p); err != nil {
		return nil, err
	}
	if w.isLocal(p) {
		if err := w.localParent(p); err != nil {
			return nil, errnoOf(err)
		}
		lf, err := os.OpenFile(w.localPath(p), localFlags(flags)|os.O_CREATE, os.FileMode(mode&0o777))
		if err != nil {
			return nil, errnoOf(err)
		}
		return &File{w: w, lf: lf}, nil
	}
	dir, name := pathkey.Split(p)
	w.mu.Lock()
	parent, err := w.dirLocked(dir)
	if err != nil {
		w.mu.Unlock()
		return nil, err
	}
	if n := w.lookupLocked(p); n != nil {
		w.mu.Unlock()
		if flags&os.O_EXCL != 0 {
			return nil, syscall.EEXIST
		}
		return w.Open(ctx, p, flags)
	}
	n := w.newNode(KindFile, name)
	n.Mode = normMode(mode)
	attach(parent, n, name)
	n.handles = 1
	n.dirty = true
	n.gen = 1
	w.mu.Unlock()
	st, err := w.newStaging(n)
	if err != nil {
		w.mu.Lock()
		w.removeLocked(n)
		w.mu.Unlock()
		return nil, errnoOf(err)
	}
	n.st = st
	f := &File{w: w, n: n, writable: true, path: p}
	f.snapshot()
	return f, nil
}

// Open opens a file. An open for reading first catches up on the change feed.
func (w *Workspace) Open(ctx context.Context, p string, flags int) (*File, error) {
	wr := flags&(os.O_WRONLY|os.O_RDWR) != 0
	if w.isLocal(p) {
		if wr && w.cfg.ReadOnly {
			return nil, syscall.EROFS
		}
		lf, err := os.OpenFile(w.localPath(p), localFlags(flags)&^os.O_CREATE, 0)
		if err != nil {
			return nil, errnoOf(err)
		}
		return &File{w: w, lf: lf}, nil
	}
	if p == MemoryPath || w.isSystem(p) {
		if wr || flags&os.O_TRUNC != 0 {
			return nil, syscall.EROFS
		}
		w.mu.Lock()
		n := w.lookupLocked(p)
		w.mu.Unlock()
		if n == nil {
			return nil, syscall.ENOENT
		}
		if n.Kind == KindDir {
			return nil, syscall.EISDIR
		}
		return &File{w: w, n: n, memory: w.readMemory(ctx)}, nil
	}
	if wr && w.cfg.ReadOnly {
		return nil, syscall.EROFS
	}
	w.revalidate(ctx)
	w.mu.Lock()
	n := w.lookupLocked(p)
	if n == nil {
		w.mu.Unlock()
		return nil, syscall.ENOENT
	}
	if n.Kind == KindDir {
		w.mu.Unlock()
		if wr {
			return nil, syscall.EISDIR
		}
		return &File{w: w, n: n}, nil
	}
	stale := n.metaStale
	n.handles++
	w.mu.Unlock()
	if stale {
		if err := w.fillMeta(ctx, n, p); err != nil {
			w.release(n)
			return nil, err
		}
	}
	f := &File{w: w, n: n, writable: wr, path: p}
	f.snapshot()
	if flags&os.O_TRUNC != 0 {
		if err := f.Truncate(ctx, 0); err != nil {
			f.Close()
			return nil, err
		}
	}
	return f, nil
}

func (f *File) snapshot() {
	w := f.w
	w.mu.Lock()
	defer w.mu.Unlock()
	n := f.n
	f.sha, f.etag, f.size, f.localGen, f.path = n.SHA, n.ETag, n.Size, n.localGen, n.path()
}

func (w *Workspace) release(n *Node) {
	w.mu.Lock()
	n.handles--
	last := n.handles == 0
	st := n.st
	dropped := false
	if last && st != nil && !n.dirty {
		n.st = nil
		dropped = true
	}
	unlinkedDirty := last && st != nil && n.dirty && n.unlinked
	if unlinkedDirty {
		n.st = nil
		n.dirty = false
		dropped = true
	}
	w.mu.Unlock()
	if dropped {
		st.drop()
	}
}

// Stat returns the handle's attributes, even after the file is deleted.
func (f *File) Stat() (Attr, error) {
	if f.lf != nil {
		fi, err := f.lf.Stat()
		if err != nil {
			return Attr{}, errnoOf(err)
		}
		return attrOfInfo(fi), nil
	}
	f.w.mu.Lock()
	defer f.w.mu.Unlock()
	a := attrOf(f.n)
	if f.memory != nil {
		a.Size = int64(len(f.memory))
	}
	return a, nil
}

// ReadAt reads from the file at off.
func (f *File) ReadAt(ctx context.Context, b []byte, off int64) (int, error) {
	if f.lf != nil {
		n, err := f.lf.ReadAt(b, off)
		if errors.Is(err, io.EOF) {
			return n, nil
		}
		return n, errnoOf2(err)
	}
	if f.n.Kind == KindDir {
		return 0, syscall.EISDIR
	}
	if f.memory != nil {
		if off >= int64(len(f.memory)) {
			return 0, nil
		}
		return copy(b, f.memory[off:]), nil
	}
	w := f.w
	w.mu.Lock()
	st := f.n.st
	gen := f.n.localGen
	w.mu.Unlock()
	// Writes made on this machine are visible to every handle at once; pinning applies only to other machines'
	// versions.
	if st != nil {
		n, err := st.f.ReadAt(b, off)
		if errors.Is(err, io.EOF) {
			return n, nil
		}
		return n, errnoOf2(err)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if gen != f.localGen {
		f.snapshotLocked()
	}
	if off >= f.size {
		return 0, nil
	}
	if f.size > LazyThreshold && f.etag != "" && !w.store.Has(f.sha) && w.store.ByETag(f.etag) == "" {
		return f.readLazy(ctx, b, off)
	}
	obj, err := f.objectLocked(ctx)
	if err != nil {
		return 0, err
	}
	n, err := obj.ReadAt(b, off)
	if errors.Is(err, io.EOF) {
		return n, nil
	}
	return n, errnoOf2(err)
}

func (f *File) snapshotLocked() {
	w := f.w
	w.mu.Lock()
	n := f.n
	f.sha, f.etag, f.size, f.localGen = n.SHA, n.ETag, n.Size, n.localGen
	w.mu.Unlock()
}

func (f *File) objectLocked(ctx context.Context) (*os.File, error) {
	w := f.w
	sha := f.sha
	if !w.store.Has(sha) {
		sha = w.store.ByETag(f.etag)
	}
	if sha == "" {
		var err error
		sha, err = w.fetchWhole(ctx, f.path, f.etag)
		if err != nil {
			return nil, err
		}
	}
	if f.obj != nil && f.objSHA == sha {
		return f.obj, nil
	}
	if f.obj != nil {
		f.obj.Close()
	}
	obj, err := os.Open(w.store.ObjectPath(sha))
	if err != nil {
		return nil, errnoOf(err)
	}
	f.obj, f.objSHA = obj, sha
	return obj, nil
}

// wholeObject returns the complete content open for reading. The caller closes it.
func (f *File) wholeObject(ctx context.Context) (*os.File, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	w := f.w
	w.mu.Lock()
	st := f.n.st
	w.mu.Unlock()
	if st != nil {
		// A file still being written: read a copy of the staging file.
		sha, _, err := w.store.Ingest(io.NewSectionReader(st.f, 0, math.MaxInt64), false)
		if err != nil {
			return nil, errnoOf(err)
		}
		r, err := os.Open(w.store.ObjectPath(sha))
		return r, errnoOf2(err)
	}
	if _, err := f.objectLocked(ctx); err != nil {
		return nil, err
	}
	r, err := os.Open(f.obj.Name())
	f.obj.Close()
	f.obj = nil
	return r, errnoOf2(err)
}

type dlCall struct {
	done chan struct{}
	sha  string
	err  error
}

// fetchWhole downloads the full content, once per version.
func (w *Workspace) fetchWhole(ctx context.Context, p, etag string) (string, error) {
	key := p + "\x00" + etag
	w.dlMu.Lock()
	if c := w.dl[key]; c != nil {
		w.dlMu.Unlock()
		select {
		case <-c.done:
			return c.sha, c.err
		case <-ctx.Done():
			return "", syscall.EINTR
		}
	}
	c := &dlCall{done: make(chan struct{})}
	w.dl[key] = c
	w.dlMu.Unlock()
	c.sha, c.err = w.download(ctx, p, etag)
	close(c.done)
	w.dlMu.Lock()
	delete(w.dl, key)
	w.dlMu.Unlock()
	return c.sha, c.err
}

func (w *Workspace) download(ctx context.Context, p, etag string) (string, error) {
	r, err := w.api.GetFile(ctx, w.space, p, api.GetOptions{Branch: w.brch})
	if err != nil {
		if api.StatusOf(err) == 404 {
			return "", syscall.ENOENT
		}
		logx.Printf("read failed: %v", err)
		return "", syscall.EIO
	}
	defer r.Body.Close()
	sha, size, err := w.store.Ingest(r.Body, false)
	if err != nil {
		logx.Printf("caching the content failed: %v", err)
		return "", syscall.EIO
	}
	w.store.MapETag(r.ETag, sha)
	w.store.MapETag(etag, shaIfSame(etag, r.ETag, sha))
	w.mu.Lock()
	if n := w.lookupLocked(p); n != nil && n.Kind == KindFile && !n.dirty && !w.pendingLocked(p) {
		n.ETag, n.SHA, n.Size = r.ETag, sha, size
	}
	w.mu.Unlock()
	return sha, nil
}

func shaIfSame(a, b, sha string) string {
	if a == b {
		return sha
	}
	return ""
}

func (f *File) readLazy(ctx context.Context, b []byte, off int64) (int, error) {
	w := f.w
	if f.part == nil {
		p, err := w.store.OpenPartial(f.etag, f.size)
		if err != nil {
			return 0, errnoOf(err)
		}
		f.part = p
	}
	if off >= f.size {
		return 0, nil
	}
	end := min(off+int64(len(b)), f.size)
	for i := off / cache.ChunkSize; i*cache.ChunkSize < end; i++ {
		if f.part.Has(i) {
			continue
		}
		if err := f.fetchChunk(ctx, i); err != nil {
			return 0, err
		}
	}
	n, err := f.part.ReadAt(b[:end-off], off)
	if errors.Is(err, io.EOF) {
		return n, nil
	}
	return n, errnoOf2(err)
}

func (f *File) fetchChunk(ctx context.Context, i int64) error {
	w := f.w
	from := i * cache.ChunkSize
	to := min(from+cache.ChunkSize, f.size) - 1
	r, err := w.api.GetFile(ctx, w.space, f.path, api.GetOptions{Branch: w.brch, From: from, To: to, IfRange: f.etag})
	if err != nil {
		logx.Printf("read failed: %v", err)
		return syscall.EIO
	}
	defer r.Body.Close()
	if !r.Partial {
		// If-Range did not match: the version changed and the one this handle is pinned to can no longer be read.
		if r.ETag != f.etag {
			return syscall.ESTALE
		}
		sha, _, err := w.store.Ingest(r.Body, false)
		if err != nil {
			return syscall.EIO
		}
		w.store.MapETag(f.etag, sha)
		obj, err := os.Open(w.store.ObjectPath(sha))
		if err != nil {
			return errnoOf(err)
		}
		defer obj.Close()
		buf := make([]byte, cache.ChunkSize)
		for k := int64(0); k*cache.ChunkSize < f.size; k++ {
			n, err := obj.ReadAt(buf, k*cache.ChunkSize)
			if err != nil && !errors.Is(err, io.EOF) {
				return syscall.EIO
			}
			if err := f.part.Fill(k, buf[:n]); err != nil {
				return errnoOf(err)
			}
		}
		return nil
	}
	b, err := io.ReadAll(r.Body)
	if err != nil {
		return syscall.EIO
	}
	if err := f.part.Fill(i, b); err != nil {
		return errnoOf(err)
	}
	return nil
}

// ensureStaging prepares a writable copy. With keep false the old content is not fetched, so O_TRUNC needs no download.
func (f *File) ensureStaging(ctx context.Context, keep bool) (*staging, error) {
	w, n := f.w, f.n
	n.stMu.Lock()
	defer n.stMu.Unlock()
	w.mu.Lock()
	st := n.st
	size := n.Size
	w.mu.Unlock()
	if st != nil {
		return st, nil
	}
	st, err := w.newStaging(n)
	if err != nil {
		return nil, errnoOf(err)
	}
	if keep && size > 0 {
		f.mu.Lock()
		f.snapshotLocked()
		obj, err := f.objectLocked(ctx)
		f.mu.Unlock()
		if err != nil {
			st.drop()
			return nil, err
		}
		if _, err := io.Copy(st.f, io.NewSectionReader(obj, 0, math.MaxInt64)); err != nil {
			st.drop()
			return nil, errnoOf(err)
		}
	}
	w.mu.Lock()
	n.st = st
	w.mu.Unlock()
	return st, nil
}

// WriteAt writes b at off.
func (f *File) WriteAt(ctx context.Context, b []byte, off int64) (int, error) {
	if f.lf != nil {
		n, err := f.lf.WriteAt(b, off)
		return n, errnoOf2(err)
	}
	if !f.writable {
		return 0, syscall.EBADF
	}
	st, err := f.ensureStaging(ctx, true)
	if err != nil {
		return 0, err
	}
	n, err := st.f.WriteAt(b, off)
	if err != nil {
		return n, errnoOf(err)
	}
	w := f.w
	w.mu.Lock()
	if end := off + int64(n); end > f.n.Size {
		f.n.Size = end
	}
	f.n.dirty = true
	f.n.gen++
	f.n.localGen++
	f.n.MTime = time.Now()
	w.mu.Unlock()
	return n, nil
}

// Truncate changes the file's length.
func (f *File) Truncate(ctx context.Context, size int64) error {
	if f.lf != nil {
		return errnoOf2(f.lf.Truncate(size))
	}
	if f.w.cfg.ReadOnly {
		return syscall.EROFS
	}
	w, n := f.w, f.n
	w.mu.Lock()
	same := n.Size == size && n.st != nil
	w.mu.Unlock()
	if same {
		return nil
	}
	st, err := f.ensureStaging(ctx, size > 0)
	if err != nil {
		return err
	}
	if err := st.f.Truncate(size); err != nil {
		return errnoOf(err)
	}
	w.mu.Lock()
	n.Size = size
	n.dirty = true
	n.gen++
	n.localGen++
	n.MTime = time.Now()
	w.mu.Unlock()
	return nil
}

// commit stores the dirty content as an object and journals it. It returns after both are durable, so a kill after this
// point loses nothing.
func (w *Workspace) commit(n *Node) error {
	n.commitMu.Lock()
	defer n.commitMu.Unlock()
	w.mu.Lock()
	if !n.dirty || n.st == nil || n.unlinked {
		w.mu.Unlock()
		return nil
	}
	gen := n.gen
	st := n.st
	w.mu.Unlock()
	sha, size, err := w.store.Ingest(io.NewSectionReader(st.f, 0, math.MaxInt64), true)
	if err != nil {
		return errnoOf(err)
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if n.unlinked {
		return nil
	}
	if n.gen == gen {
		n.dirty = false
	}
	p := n.path()
	op := &journal.Op{Kind: journal.OpPut, Path: p, SHA256: sha, Size: size, Mode: n.Mode, Created: !n.Remote}
	if err := w.enqueueLocked(op); err != nil {
		return err
	}
	if p == "/"+ignore.FileName && w.cfg.LocalIgnored {
		if b, err := os.ReadFile(w.store.ObjectPath(sha)); err == nil {
			w.ig.Store(ignore.New(string(b)))
		}
	}
	return nil
}

// Flush corresponds to close(2) and triggers the asynchronous upload.
func (f *File) Flush() error {
	if f.lf != nil || f.n == nil || !f.writable {
		return nil
	}
	return f.w.commit(f.n)
}

// Sync corresponds to fsync(2). It guarantees local durability only; visibility on other machines is what drain
// confirms.
func (f *File) Sync() error {
	if f.lf != nil {
		return errnoOf2(f.lf.Sync())
	}
	if f.n == nil || !f.writable {
		return nil
	}
	return f.w.commit(f.n)
}

// Close releases the handle.
func (f *File) Close() error {
	if f.lf != nil {
		return errnoOf2(f.lf.Close())
	}
	f.mu.Lock()
	if f.closed {
		f.mu.Unlock()
		return nil
	}
	f.closed = true
	if f.obj != nil {
		f.obj.Close()
	}
	if f.part != nil {
		f.part.Close()
	}
	f.mu.Unlock()
	if f.memory != nil || f.n == nil || f.n.Kind == KindDir {
		return nil
	}
	var err error
	if f.writable {
		err = f.w.commit(f.n)
	}
	f.w.release(f.n)
	return err
}

// FlushDirty journals every dirty file that is still open. Drain does this first.
func (w *Workspace) FlushDirty() {
	var dirty []*Node
	w.mu.Lock()
	var walk func(n *Node)
	walk = func(n *Node) {
		for _, k := range n.kids {
			if k.Kind == KindDir {
				walk(k)
			} else if k.dirty {
				dirty = append(dirty, k)
			}
		}
	}
	walk(w.root)
	w.mu.Unlock()
	for _, n := range dirty {
		if err := w.commit(n); err != nil {
			logx.Printf("writing the journal failed: %v", err)
		}
	}
}

func (w *Workspace) readNodeBytes(ctx context.Context, n *Node) ([]byte, error) {
	f := &File{w: w, n: n}
	f.snapshot()
	r, err := f.wholeObject(ctx)
	if err != nil {
		return nil, err
	}
	defer r.Close()
	return io.ReadAll(r)
}

func (w *Workspace) closeDownloads() {}

// memoryView caches the read-only memory file.
type memoryView struct {
	mu   sync.Mutex
	data []byte
	etag string
	set  bool
}

func (w *Workspace) addVirtualLocked() {
	dir := w.ensureDirLocked("/.mirabase/memory")
	for n := dir; n != w.root; n = n.parent {
		n.virtual = true
		n.Mode = 0o555
	}
	n := w.newNode(KindFile, "MEMORY.md")
	n.virtual = true
	n.Mode = 0o444
	attach(dir, n, "MEMORY.md")
}

func (w *Workspace) readMemory(ctx context.Context) []byte {
	w.refreshMemory(ctx)
	w.memory.mu.Lock()
	defer w.memory.mu.Unlock()
	return append([]byte{}, w.memory.data...)
}

func (w *Workspace) refreshMemory(ctx context.Context) {
	cctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	b, etag, err := w.api.ReadMemoryView(cctx, w.space, MemoryPath)
	if err != nil {
		// A server without this view answers 404 or 403: the file stays, empty, and reads do not fail.
		if api.StatusOf(err) != 404 && api.StatusOf(err) != 403 {
			logx.Printf("reading MEMORY.md failed, using the previous content: %v", err)
		}
		return
	}
	w.memory.mu.Lock()
	changed := !w.memory.set || w.memory.etag != etag
	w.memory.data, w.memory.etag, w.memory.set = b, etag, true
	w.memory.mu.Unlock()
	w.mu.Lock()
	if n := w.lookupLocked(MemoryPath); n != nil {
		n.Size = int64(len(b))
		if changed {
			n.MTime = time.Now()
		}
	}
	w.mu.Unlock()
}

// MemoryBytes returns the cached memory content, which sync writes into the directory.
func (w *Workspace) MemoryBytes(ctx context.Context) []byte { return w.readMemory(ctx) }

func (w *Workspace) memoryLoop() {
	defer w.wg.Done()
	w.refreshMemory(w.ctx)
	t := time.NewTicker(time.Minute)
	defer t.Stop()
	for {
		select {
		case <-w.ctx.Done():
			return
		case <-t.C:
			w.refreshMemory(w.ctx)
		}
	}
}

// StatFS returns the capacity of the local state directory, for df.
func (w *Workspace) StatFS() (syscall.Statfs_t, error) {
	var st syscall.Statfs_t
	err := syscall.Statfs(filepath.Dir(w.stage), &st)
	return st, err
}
