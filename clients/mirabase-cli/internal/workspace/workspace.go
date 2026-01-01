// Package workspace is the core shared by mount and sync: the in-memory tree, the local write journal, the content
// cache, the uploader and change feed invalidation. Mount and sync are two front ends over the same cache and journal.
package workspace

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/cache"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/ignore"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/journal"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/logx"
)

// MemoryPath is the read-only virtual memory file.
const MemoryPath = "/.mirabase/memory/MEMORY.md"

const (
	// PutLimit is the largest content sent with PUT; anything larger uses a multipart upload. It equals the server's
	// MULTIPART_THRESHOLD_BYTES.
	PutLimit = 16 << 20
	// LazyThreshold is the size above which a file is read in Range chunks rather than in one request.
	LazyThreshold = 8 << 20
	debounce      = 150 * time.Millisecond
	cacheLimit    = 20 << 30
)

// Config configures a workspace.
type Config struct {
	API      *api.Client
	Meta     *Meta
	StateDir string
	ReadOnly bool
	// RevalidateTTL is the minimum interval between change feed checks on open; 0 checks on every open.
	RevalidateTTL time.Duration
	// LocalIgnored stores ignored content in the state directory (mount). Under sync it stays in the user's directory.
	LocalIgnored bool
}

// Workspace is an open workspace.
type Workspace struct {
	cfg   Config
	api   *api.Client
	space string
	brch  string

	lock    *lockFile
	j       *journal.Journal
	store   *cache.Store
	ig      atomic.Pointer[ignore.Matcher]
	stage   string
	localFS string

	mu      sync.Mutex
	cond    *sync.Cond
	root    *Node
	nextIno uint64
	queue   []*qop
	state   *persisted
	failed  int

	// Upload state.
	kick     chan struct{}
	hurry    atomic.Int32
	lastErr  error
	authHeld bool

	// Change feed.
	feedMu        sync.Mutex
	inflight      map[string]int
	deferred      []api.Change
	lastSync      atomic.Int64
	lastRevalFail atomic.Int64
	revalCall     *revalCall
	revalMu       sync.Mutex
	ownMoves      []ownMove
	refreshWant   atomic.Bool

	// Content reads.
	dlMu sync.Mutex
	dl   map[string]*dlCall

	memory memoryView

	// Callbacks for sync.
	OnRemoteChange func(path string)
	OnRefresh      func()
	BeforeDrain    func(ctx context.Context)

	headless bool
	ctx      context.Context
	cancel   context.CancelFunc
	wg       sync.WaitGroup
	ln       net.Listener
}

type ownMove struct {
	path string
	at   time.Time
}

// Open takes the lock and recovers the journal. Nothing touches the network before Start.
func Open(cfg Config) (*Workspace, error) {
	if err := os.MkdirAll(cfg.StateDir, 0o700); err != nil {
		return nil, err
	}
	lock, err := acquireLock(cfg.StateDir)
	if err != nil {
		return nil, err
	}
	j, pending, err := journal.Open(filepath.Join(cfg.StateDir, "journal"))
	if err != nil {
		lock.release()
		return nil, err
	}
	store, err := cache.Open(filepath.Join(cfg.StateDir, "cache"))
	if err != nil {
		j.Close()
		lock.release()
		return nil, err
	}
	w := &Workspace{
		cfg: cfg, api: cfg.API, space: cfg.Meta.Space, brch: cfg.Meta.Branch,
		lock: lock, j: j, store: store,
		stage:    filepath.Join(cfg.StateDir, "staging"),
		localFS:  filepath.Join(cfg.StateDir, "local"),
		kick:     make(chan struct{}, 1),
		inflight: map[string]int{},
		dl:       map[string]*dlCall{},
		nextIno:  1,
	}
	w.cond = sync.NewCond(&w.mu)
	w.ig.Store(ignore.New(""))
	w.root = &Node{Ino: 1, Kind: KindDir, Mode: 0o755, kids: map[string]*Node{}, Remote: true, MTime: time.Now()}
	w.state = loadPersisted(cfg.StateDir)
	w.ctx, w.cancel = context.WithCancel(context.Background())
	if err := os.MkdirAll(w.localFS, 0o700); err != nil {
		w.Close()
		return nil, err
	}
	if err := w.recoverStaging(); err != nil {
		w.Close()
		return nil, err
	}
	w.queue = make([]*qop, 0, len(pending))
	for _, op := range pending {
		w.queue = append(w.queue, &qop{Op: op})
		if op.SHA256 != "" {
			store.Pin(op.SHA256)
		}
	}
	if fails, err := journal.Failures(w.journalDir()); err == nil {
		for _, f := range fails {
			if f.Op.SHA256 != "" {
				store.Pin(f.Op.SHA256)
			}
		}
		w.failed = len(fails)
	}
	return w, nil
}

func (w *Workspace) journalDir() string { return filepath.Join(w.cfg.StateDir, "journal") }

// recoverStaging handles files left unclosed by the previous run. They were never journalled and may be incomplete, so
// they must not be uploaded as writes; nor may they be deleted silently, so they move to orphans/ with a log line.
func (w *Workspace) recoverStaging() error {
	if err := os.MkdirAll(w.stage, 0o700); err != nil {
		return err
	}
	ents, err := os.ReadDir(w.stage)
	if err != nil {
		return err
	}
	orphans := filepath.Join(w.cfg.StateDir, "orphans")
	n := 0
	for _, e := range ents {
		if err := os.MkdirAll(orphans, 0o700); err != nil {
			return err
		}
		if err := os.Rename(filepath.Join(w.stage, e.Name()), filepath.Join(orphans, e.Name())); err != nil {
			return err
		}
		n++
	}
	if n > 0 {
		logx.Printf("%d files were not closed before the last exit; their content is incomplete, was not uploaded and is kept in %s", n/2+n%2, orphans)
	}
	return nil
}

// PendingCount returns the number of operations waiting to be uploaded.
func (w *Workspace) PendingCount() int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return len(w.queue)
}

// Start builds the tree, replays the journal and starts the uploader and the change feed loop.
func (w *Workspace) Start(ctx context.Context) error {
	nodes, cursor, err := w.api.ListTree(ctx, w.space, w.brch)
	if err != nil {
		return fmt.Errorf("read tree: %w", err)
	}
	w.mu.Lock()
	// Build the tree as the server has it first, then replay the whole journal: a rename must find its source in the
	// tree.
	queue := w.queue
	w.queue = nil
	w.mergeTreeLocked(nodes)
	w.queue = queue
	w.addVirtualLocked()
	recovered := len(w.queue)
	for _, q := range w.queue {
		w.applyOpLocked(q.Op)
	}
	if w.state.Cursor == "" {
		w.state.Cursor = cursor
	}
	w.mu.Unlock()
	if recovered > 0 {
		logx.Printf("recovered %d writes not yet uploaded from the local journal", recovered)
	}
	w.loadIgnoreFromTree(ctx)
	w.lastSync.Store(0)
	if err := w.catchUp(ctx); err != nil {
		if api.CodeOf(err) == "cursor_expired" {
			w.mu.Lock()
			w.state.Cursor = cursor
			w.mu.Unlock()
		} else {
			logx.Printf("catching up on the change feed failed, will retry: %v", err)
		}
	}
	if !w.cfg.ReadOnly {
		w.wg.Add(1)
		go w.uploadLoop()
	}
	w.wg.Add(2)
	go w.feedLoop()
	go w.memoryLoop()
	return w.serveCtl()
}

// StartHeadless runs only the uploader and change feed catch-up, for drain when no long-running process exists.
func (w *Workspace) StartHeadless() {
	w.headless = true
	w.mu.Lock()
	for _, q := range w.queue {
		w.applyOpLocked(q.Op)
	}
	w.mu.Unlock()
	w.hurry.Add(1)
	w.wg.Add(1)
	go w.uploadLoop()
}

// mergeTreeLocked merges a full listing into the tree. Paths with local writes not yet uploaded keep the local state.
func (w *Workspace) mergeTreeLocked(nodes []api.TreeNode) {
	seen := map[*Node]bool{w.root: true}
	for i := range nodes {
		tn := &nodes[i]
		if isReserved(tn.Path) {
			continue
		}
		if w.pendingLocked(tn.Path) {
			if n := w.lookupLocked(tn.Path); n != nil {
				seen[n] = true
			}
			continue
		}
		if n := w.lookupLocked(tn.Path); n != nil && n.dirty {
			seen[n] = true
			continue
		}
		seen[w.upsertLocked(tn)] = true
	}
	// Ancestors count as seen too.
	for n := range seen {
		for p := n.parent; p != nil && !seen[p]; p = p.parent {
			seen[p] = true
		}
	}
	var drop []*Node
	var walk func(n *Node)
	walk = func(n *Node) {
		for _, k := range n.kids {
			if k.virtual {
				continue
			}
			if !seen[k] && k.Remote && !k.dirty && k.handles == 0 && !w.pendingLocked(k.path()) {
				drop = append(drop, k)
				continue
			}
			if k.Kind == KindDir {
				walk(k)
			}
		}
	}
	walk(w.root)
	for _, n := range drop {
		w.removeLocked(n)
	}
}

// RefreshTree rereads the whole tree. It is used when the change feed cursor has expired or a page cannot be
// interpreted.
func (w *Workspace) RefreshTree(ctx context.Context) error {
	nodes, cursor, err := w.api.ListTree(ctx, w.space, w.brch)
	if err != nil {
		return err
	}
	w.mu.Lock()
	w.mergeTreeLocked(nodes)
	w.state.Cursor = cursor
	w.saveStateLocked()
	w.mu.Unlock()
	if w.OnRefresh != nil {
		w.OnRefresh()
	}
	return nil
}

func (w *Workspace) saveStateLocked() {
	if len(w.state.Own) > 10000 {
		var oldest string
		var at int64 = 1 << 62
		for k, v := range w.state.Own {
			if v.At < at {
				oldest, at = k, v.At
			}
		}
		delete(w.state.Own, oldest)
	}
	if err := savePersisted(w.cfg.StateDir, w.state); err != nil {
		logx.Printf("writing the state file failed: %v", err)
	}
}

// LoadIgnore replaces the user's ignore rules.
func (w *Workspace) LoadIgnore(text string) { w.ig.Store(ignore.New(text)) }

func (w *Workspace) loadIgnoreFromTree(ctx context.Context) {
	if !w.cfg.LocalIgnored {
		return
	}
	w.mu.Lock()
	n := w.lookupLocked("/" + ignore.FileName)
	w.mu.Unlock()
	if n == nil {
		return
	}
	if b, err := w.readNodeBytes(ctx, n); err == nil {
		w.LoadIgnore(string(b))
	} else {
		logx.Printf("reading %s failed, using the default rules only: %v", ignore.FileName, err)
	}
}

// Ignored reports whether the path stays local only.
func (w *Workspace) Ignored(p string, isDir, known bool) bool {
	return w.ig.Load().Match(p, isDir, known)
}

// Close stops background work and releases the lock. The journal stays for the next run to recover.
func (w *Workspace) Close() error {
	w.cancel()
	if w.ln != nil {
		w.ln.Close()
	}
	w.wg.Wait()
	w.mu.Lock()
	if w.state != nil {
		w.saveStateLocked()
	}
	w.mu.Unlock()
	w.closeDownloads()
	err := w.j.Close()
	w.lock.release()
	return err
}

// Store returns the content cache.
func (w *Workspace) Store() *cache.Store { return w.store }

// BranchID returns the branch id.
func (w *Workspace) BranchID() string { return w.brch }

func isCanceled(err error) bool {
	return errors.Is(err, context.Canceled)
}
