package workspace

import (
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/journal"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/pathkey"
)

// Kind is the type of a node.
type Kind int

// Node kinds.
const (
	KindFile Kind = iota
	KindDir
	KindSymlink
)

// Node is a node of the in-memory tree. Workspace.mu guards every field except stMu and commitMu.
//
// Open files hold the Node pointer, not a path, so a handle keeps working after rename or unlink.
type Node struct {
	Ino    uint64
	name   string
	parent *Node
	kids   map[string]*Node

	Kind   Kind
	Size   int64
	Mode   uint32
	ETag   string
	SHA    string
	Target string
	MTime  time.Time

	// Remote means the server already has this path.
	Remote bool
	// virtual marks a read-only virtual node under .mirabase.
	virtual bool
	// metaStale means the tree listing gave no size or ETag; HEAD the path before using them.
	metaStale bool

	st       *staging
	dirty    bool
	gen      uint64
	localGen uint64
	handles  int
	unlinked bool
	lastPath string

	stMu     sync.Mutex
	commitMu sync.Mutex
}

func (n *Node) path() string {
	if n.unlinked {
		return n.lastPath
	}
	if n.parent == nil {
		return "/"
	}
	var parts []string
	for c := n; c.parent != nil; c = c.parent {
		parts = append(parts, c.name)
	}
	var b strings.Builder
	for i := len(parts) - 1; i >= 0; i-- {
		b.WriteByte('/')
		b.WriteString(parts[i])
	}
	return b.String()
}

func (w *Workspace) newNode(kind Kind, name string) *Node {
	w.nextIno++
	n := &Node{Ino: w.nextIno, name: name, Kind: kind, Mode: 0o644, MTime: time.Now()}
	if kind == KindDir {
		n.kids = map[string]*Node{}
		n.Mode = 0o755
	}
	return n
}

func (w *Workspace) lookupLocked(p string) *Node {
	if p == "/" {
		return w.root
	}
	cur := w.root
	for _, name := range strings.Split(strings.TrimPrefix(p, "/"), "/") {
		if cur.Kind != KindDir {
			return nil
		}
		cur = cur.kids[pathkey.Key(name)]
		if cur == nil {
			return nil
		}
	}
	return cur
}

func attach(parent, n *Node, name string) {
	n.name = name
	n.parent = parent
	parent.kids[pathkey.Key(name)] = n
}

func detach(n *Node) {
	if n.parent != nil {
		delete(n.parent.kids, pathkey.Key(n.name))
		n.parent = nil
	}
}

// removeLocked detaches a node from the tree. Open handles stay valid.
func (w *Workspace) removeLocked(n *Node) {
	if n.Kind == KindDir {
		for _, k := range n.kids {
			w.removeLocked(k)
		}
	}
	n.lastPath = n.path()
	detach(n)
	n.unlinked = true
}

func (w *Workspace) ensureDirLocked(p string) *Node {
	if p == "/" {
		return w.root
	}
	cur := w.root
	for _, name := range strings.Split(strings.TrimPrefix(p, "/"), "/") {
		next := cur.kids[pathkey.Key(name)]
		if next != nil && next.Kind != KindDir {
			w.removeLocked(next)
			next = nil
		}
		if next == nil {
			next = w.newNode(KindDir, name)
			attach(cur, next, name)
		}
		cur = next
	}
	return cur
}

func parseMode(s string) uint32 {
	if s == "" {
		return 0o644
	}
	if v, err := strconv.ParseUint(s, 8, 32); err == nil {
		return normMode(uint32(v))
	}
	return 0o644
}

// normMode keeps only the executable bit.
func normMode(m uint32) uint32 {
	if m&0o111 != 0 {
		return 0o755
	}
	return 0o644
}

func modeString(m uint32) string { return strconv.FormatUint(uint64(normMode(m)), 8) }

// upsertLocked writes a server node into the tree. The caller filters out paths with local changes in progress.
func (w *Workspace) upsertLocked(tn *api.TreeNode) *Node {
	dir, name := pathkey.Split(tn.Path)
	parent := w.ensureDirLocked(dir)
	key := pathkey.Key(name)
	n := parent.kids[key]
	kind := KindFile
	switch tn.Kind {
	case "dir":
		kind = KindDir
	case "symlink":
		kind = KindSymlink
	}
	if n != nil && n.Kind != kind {
		w.removeLocked(n)
		n = nil
	}
	if n == nil {
		n = w.newNode(kind, name)
		attach(parent, n, name)
	}
	n.name = name
	n.Remote = true
	if t, err := time.Parse(time.RFC3339Nano, tn.UpdatedAt); err == nil {
		n.MTime = t
	}
	switch kind {
	case KindDir:
	case KindSymlink:
		n.Target = tn.LinkTarget
		n.Size = int64(len(tn.LinkTarget))
		n.Mode = 0o755
	default:
		if tn.Mode != "" {
			n.Mode = parseMode(tn.Mode)
		}
		if tn.ETag == "" || tn.Size == nil {
			n.metaStale = true
			n.SHA = ""
			n.ETag = ""
			return n
		}
		n.metaStale = false
		if tn.ETag != n.ETag {
			n.ETag = tn.ETag
			n.SHA = tn.SHA256
		}
		n.Size = *tn.Size
	}
	return n
}

// applyOpLocked applies one write to the in-memory tree. Journal replay on recovery uses the same function.
func (w *Workspace) applyOpLocked(op *journal.Op) {
	switch op.Kind {
	case journal.OpPut:
		dir, name := pathkey.Split(op.Path)
		parent := w.ensureDirLocked(dir)
		n := parent.kids[pathkey.Key(name)]
		if n != nil && n.Kind != KindFile {
			w.removeLocked(n)
			n = nil
		}
		if n == nil {
			n = w.newNode(KindFile, name)
			attach(parent, n, name)
		}
		n.SHA, n.ETag, n.Size, n.Mode = op.SHA256, "", op.Size, normMode(op.Mode)
		n.metaStale = false
		n.MTime = time.Now()
		n.localGen++
	case journal.OpDelete:
		if n := w.lookupLocked(op.Path); n != nil && n != w.root {
			w.removeLocked(n)
		}
	case journal.OpMkdir:
		w.ensureDirLocked(op.Path)
	case journal.OpSymlink:
		dir, name := pathkey.Split(op.Path)
		parent := w.ensureDirLocked(dir)
		if n := parent.kids[pathkey.Key(name)]; n != nil {
			w.removeLocked(n)
		}
		n := w.newNode(KindSymlink, name)
		n.Target, n.Size, n.Mode = op.Target, int64(len(op.Target)), 0o755
		attach(parent, n, name)
	case journal.OpChmod:
		if n := w.lookupLocked(op.Path); n != nil {
			n.Mode = normMode(op.Mode)
		}
	case journal.OpRename:
		n := w.lookupLocked(op.Path)
		if n == nil {
			return
		}
		dir, name := pathkey.Split(op.To)
		parent := w.ensureDirLocked(dir)
		if t := parent.kids[pathkey.Key(name)]; t != nil && t != n {
			w.removeLocked(t)
		}
		detach(n)
		attach(parent, n, name)
	}
}

// DirEnt is one directory entry.
type DirEnt struct {
	Name string
	Kind Kind
	Ino  uint64
}

func sortEnts(e []DirEnt) {
	sort.Slice(e, func(a, b int) bool { return e[a].Name < e[b].Name })
}
