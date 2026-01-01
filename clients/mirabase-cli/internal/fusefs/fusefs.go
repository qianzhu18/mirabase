// Package fusefs adapts workspace to FUSE. The semantics live in workspace; this package only translates calls.
package fusefs

import (
	"context"
	"errors"
	"os"
	"syscall"
	"time"

	"github.com/hanwen/go-fuse/v2/fs"
	"github.com/hanwen/go-fuse/v2/fuse"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/pathkey"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/workspace"
)

// node addresses the workspace by path. The path comes from the kernel's tree, which go-fuse updates on rename.
type node struct {
	fs.Inode
	w *workspace.Workspace
}

var (
	_ fs.NodeLookuper      = (*node)(nil)
	_ fs.NodeGetattrer     = (*node)(nil)
	_ fs.NodeSetattrer     = (*node)(nil)
	_ fs.NodeReaddirer     = (*node)(nil)
	_ fs.NodeMkdirer       = (*node)(nil)
	_ fs.NodeRmdirer       = (*node)(nil)
	_ fs.NodeUnlinker      = (*node)(nil)
	_ fs.NodeRenamer       = (*node)(nil)
	_ fs.NodeCreater       = (*node)(nil)
	_ fs.NodeOpener        = (*node)(nil)
	_ fs.NodeSymlinker     = (*node)(nil)
	_ fs.NodeReadlinker    = (*node)(nil)
	_ fs.NodeStatfser      = (*node)(nil)
	_ fs.NodeGetxattrer    = (*node)(nil)
	_ fs.NodeSetxattrer    = (*node)(nil)
	_ fs.NodeRemovexattrer = (*node)(nil)
	_ fs.NodeListxattrer   = (*node)(nil)
	_ fs.NodeFsyncer       = (*node)(nil)
	_ fs.NodeLinker        = (*node)(nil)
	_ fs.NodeMknoder       = (*node)(nil)
)

func (n *node) path() string { return "/" + n.Path(nil) }

func (n *node) child(name string) string { return pathkey.Join(n.path(), name) }

func errno(err error) syscall.Errno {
	if err == nil {
		return 0
	}
	var e syscall.Errno
	if errors.As(err, &e) {
		return e
	}
	return syscall.EIO
}

func stable(a workspace.Attr) fs.StableAttr {
	return fs.StableAttr{Mode: typeBits(a.Kind), Ino: a.Ino}
}

func typeBits(k workspace.Kind) uint32 {
	switch k {
	case workspace.KindDir:
		return syscall.S_IFDIR
	case workspace.KindSymlink:
		return syscall.S_IFLNK
	}
	return syscall.S_IFREG
}

func fill(a workspace.Attr, out *fuse.Attr) {
	out.Ino = a.Ino
	out.Size = uint64(a.Size)
	out.Blocks = (out.Size + 511) / 512
	out.Mode = typeBits(a.Kind) | (a.Mode & 0o7777)
	out.Nlink = 1
	if a.Kind == workspace.KindDir {
		out.Nlink = 2
	}
	s, ns := uint64(a.MTime.Unix()), uint32(a.MTime.Nanosecond())
	out.Mtime, out.Mtimensec = s, ns
	out.Ctime, out.Ctimensec = s, ns
	out.Atime, out.Atimensec = s, ns
	out.Uid = uint32(os.Getuid())
	out.Gid = uint32(os.Getgid())
	out.Blksize = 4096
}

// Lookup runs on every path resolution: EntryTimeout is 0, so the kernel never trusts its cached entries.
func (n *node) Lookup(ctx context.Context, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	a, err := n.w.Stat(ctx, n.child(name))
	if err != nil {
		return nil, errno(err)
	}
	fill(a, &out.Attr)
	ch := n.NewInode(ctx, &node{w: n.w}, stable(a))
	return ch, 0
}

func (n *node) Getattr(ctx context.Context, h fs.FileHandle, out *fuse.AttrOut) syscall.Errno {
	if f, ok := h.(*file); ok {
		a, err := f.f.Stat()
		if err != nil {
			return errno(err)
		}
		fill(a, &out.Attr)
		return 0
	}
	a, err := n.w.Stat(ctx, n.path())
	if err != nil {
		return errno(err)
	}
	fill(a, &out.Attr)
	return 0
}

func (n *node) Setattr(ctx context.Context, h fs.FileHandle, in *fuse.SetAttrIn, out *fuse.AttrOut) syscall.Errno {
	p := n.path()
	f, _ := h.(*file)
	if sz, ok := in.GetSize(); ok {
		var err error
		if f != nil {
			err = f.f.Truncate(ctx, int64(sz))
		} else {
			err = n.w.Truncate(ctx, p, int64(sz))
		}
		if err != nil {
			return errno(err)
		}
	}
	if m, ok := in.GetMode(); ok {
		if err := n.w.Chmod(p, m); err != nil {
			return errno(err)
		}
	}
	if t, ok := in.GetMTime(); ok {
		if err := n.w.Utimes(p, t); err != nil {
			return errno(err)
		}
	}
	// uid and gid are not stored in a branch; report success so that tools such as sed -i can fchown.
	return n.Getattr(ctx, h, out)
}

func (n *node) Readdir(ctx context.Context) (fs.DirStream, syscall.Errno) {
	n.w.Revalidate(ctx)
	ents, err := n.w.ReadDir(n.path())
	if err != nil {
		return nil, errno(err)
	}
	out := make([]fuse.DirEntry, 0, len(ents))
	for _, e := range ents {
		out = append(out, fuse.DirEntry{Name: e.Name, Mode: typeBits(e.Kind), Ino: e.Ino})
	}
	return fs.NewListDirStream(out), 0
}

func (n *node) newChild(ctx context.Context, p string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	a, err := n.w.Stat(ctx, p)
	if err != nil {
		return nil, errno(err)
	}
	fill(a, &out.Attr)
	return n.NewInode(ctx, &node{w: n.w}, stable(a)), 0
}

func (n *node) Mkdir(ctx context.Context, name string, mode uint32, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	p := n.child(name)
	if err := n.w.Mkdir(p); err != nil {
		return nil, errno(err)
	}
	return n.newChild(ctx, p, out)
}

func (n *node) Rmdir(ctx context.Context, name string) syscall.Errno {
	return errno(n.w.Rmdir(n.child(name)))
}

func (n *node) Unlink(ctx context.Context, name string) syscall.Errno {
	return errno(n.w.Unlink(n.child(name)))
}

const (
	renameNoReplace = 1
	renameExchange  = 2
)

func (n *node) Rename(ctx context.Context, name string, newParent fs.InodeEmbedder, newName string, flags uint32) syscall.Errno {
	if flags&renameExchange != 0 {
		return syscall.ENOTSUP
	}
	np, ok := newParent.(*node)
	if !ok {
		return syscall.EXDEV
	}
	return errno(n.w.Rename(ctx, n.child(name), np.child(newName), flags&renameNoReplace != 0))
}

func (n *node) Create(ctx context.Context, name string, flags uint32, mode uint32, out *fuse.EntryOut) (*fs.Inode, fs.FileHandle, uint32, syscall.Errno) {
	p := n.child(name)
	f, err := n.w.Create(ctx, p, mode, int(flags))
	if err != nil {
		return nil, nil, 0, errno(err)
	}
	ch, e := n.newChild(ctx, p, out)
	if e != 0 {
		f.Close()
		return nil, nil, 0, e
	}
	return ch, &file{f: f}, 0, 0
}

func (n *node) Open(ctx context.Context, flags uint32) (fs.FileHandle, uint32, syscall.Errno) {
	f, err := n.w.Open(ctx, n.path(), int(flags))
	if err != nil {
		return nil, 0, errno(err)
	}
	// FOPEN_KEEP_CACHE is left unset so the kernel drops the page cache on every open; close-to-open depends on it.
	return &file{f: f}, 0, 0
}

func (n *node) Symlink(ctx context.Context, target, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	p := n.child(name)
	if err := n.w.Symlink(target, p); err != nil {
		return nil, errno(err)
	}
	return n.newChild(ctx, p, out)
}

func (n *node) Readlink(ctx context.Context) ([]byte, syscall.Errno) {
	s, err := n.w.Readlink(n.path())
	if err != nil {
		return nil, errno(err)
	}
	return []byte(s), 0
}

func (n *node) Statfs(ctx context.Context, out *fuse.StatfsOut) syscall.Errno {
	st, err := n.w.StatFS()
	if err != nil {
		return errno(err)
	}
	out.FromStatfsT(&st)
	return 0
}

func (n *node) Getxattr(ctx context.Context, attr string, dest []byte) (uint32, syscall.Errno) {
	return 0, syscall.ENODATA
}

// Setxattr returns ENOTSUP rather than the default ENODATA. Extended attributes are not stored in a branch, and sed and
// cp -p treat only ENOTSUP as "unsupported" when they copy ACLs.
func (n *node) Setxattr(ctx context.Context, attr string, data []byte, flags uint32) syscall.Errno {
	return syscall.ENOTSUP
}

func (n *node) Removexattr(ctx context.Context, attr string) syscall.Errno { return syscall.ENOTSUP }

func (n *node) Listxattr(ctx context.Context, dest []byte) (uint32, syscall.Errno) { return 0, 0 }

func (n *node) Fsync(ctx context.Context, h fs.FileHandle, flags uint32) syscall.Errno {
	if f, ok := h.(*file); ok {
		return f.Fsync(ctx, flags)
	}
	return 0
}

// Link is unsupported: a branch has no hard links.
func (n *node) Link(ctx context.Context, target fs.InodeEmbedder, name string, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	return nil, syscall.ENOTSUP
}

// Mknod is unsupported: a branch has no device files or FIFOs.
func (n *node) Mknod(ctx context.Context, name string, mode uint32, dev uint32, out *fuse.EntryOut) (*fs.Inode, syscall.Errno) {
	return nil, syscall.ENOTSUP
}

type file struct {
	f *workspace.File
}

var (
	_ fs.FileReader   = (*file)(nil)
	_ fs.FileWriter   = (*file)(nil)
	_ fs.FileFlusher  = (*file)(nil)
	_ fs.FileFsyncer  = (*file)(nil)
	_ fs.FileReleaser = (*file)(nil)
)

func (h *file) Read(ctx context.Context, dest []byte, off int64) (fuse.ReadResult, syscall.Errno) {
	n, err := h.f.ReadAt(ctx, dest, off)
	if err != nil {
		return nil, errno(err)
	}
	return fuse.ReadResultData(dest[:n]), 0
}

func (h *file) Write(ctx context.Context, data []byte, off int64) (uint32, syscall.Errno) {
	n, err := h.f.WriteAt(ctx, data, off)
	return uint32(n), errno(err)
}

func (h *file) Flush(ctx context.Context) syscall.Errno { return errno(h.f.Flush()) }

func (h *file) Fsync(ctx context.Context, flags uint32) syscall.Errno { return errno(h.f.Sync()) }

func (h *file) Release(ctx context.Context) syscall.Errno { return errno(h.f.Close()) }

// Mount mounts w at dir. All timeouts are 0: consistency comes from the workspace's in-memory tree, and querying it
// makes no network calls.
func Mount(dir string, w *workspace.Workspace, readOnly bool) (*fuse.Server, error) {
	var zero time.Duration
	opts := &fs.Options{
		EntryTimeout:    &zero,
		AttrTimeout:     &zero,
		NegativeTimeout: &zero,
		MountOptions: fuse.MountOptions{
			FsName:        "mirabase",
			Name:          "mirabase",
			MaxBackground: 64,
			DirectMount:   true,
		},
		NullPermissions: true,
	}
	if readOnly {
		opts.MountOptions.Options = append(opts.MountOptions.Options, "ro")
	}
	return fs.Mount(dir, &node{w: w}, opts)
}
