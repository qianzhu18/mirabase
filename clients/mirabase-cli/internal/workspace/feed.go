package workspace

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/logx"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/pathkey"
)

func isReserved(p string) bool {
	return p == "/.mirabase" || strings.HasPrefix(p, "/.mirabase/")
}

// feedLoop long-polls the branch's change feed and invalidates cached state.
func (w *Workspace) feedLoop() {
	defer w.wg.Done()
	backoff := time.Second
	for w.ctx.Err() == nil {
		if w.refreshWant.Swap(false) {
			if err := w.RefreshTree(w.ctx); err != nil && !isCanceled(err) {
				logx.Printf("refreshing the tree failed: %v", err)
				w.refreshWant.Store(true)
			}
		}
		w.mu.Lock()
		cursor := w.state.Cursor
		w.mu.Unlock()
		start := time.Now()
		page, err := w.api.Changes(w.ctx, w.space, w.brch, cursor, 25)
		if err == nil {
			err = w.applyPage(cursor, start, page)
		}
		switch {
		case err == nil:
			backoff = time.Second
		case isCanceled(err) || w.ctx.Err() != nil:
			return
		case api.CodeOf(err) == "cursor_expired":
			w.refreshWant.Store(true)
		default:
			if api.CodeOf(err) != "too_many_waiters" {
				logx.Printf("reading the change feed failed, retrying in %v: %v", backoff, err)
			}
			select {
			case <-w.ctx.Done():
				return
			case <-time.After(backoff):
			}
			if backoff *= 2; backoff > 30*time.Second {
				backoff = 30 * time.Second
			}
		}
	}
}

func (w *Workspace) applyPage(cursor string, start time.Time, page *api.ChangeFeed) error {
	w.feedMu.Lock()
	defer w.feedMu.Unlock()
	w.mu.Lock()
	stale := w.state.Cursor != cursor
	w.mu.Unlock()
	if stale {
		// Another caller already advanced past this range, so this page is stale and is not processed again.
		return nil
	}
	for i := range page.Data {
		w.applyEvent(&page.Data[i])
	}
	w.mu.Lock()
	w.state.Cursor = page.Cursor
	w.saveStateLocked()
	w.mu.Unlock()
	if !page.HasMore {
		w.lastSync.Store(start.UnixNano())
	}
	return nil
}

func (w *Workspace) applyEvent(ev *api.Change) {
	if ev.Path == "" {
		w.refreshWant.Store(true)
		return
	}
	if isReserved(ev.Path) {
		return
	}
	w.mu.Lock()
	// A path being uploaded waits for its receipt: until then this event cannot be told apart from our own write.
	if w.inflight[ev.Path] > 0 {
		w.deferred = append(w.deferred, *ev)
		w.mu.Unlock()
		return
	}
	pending := w.pendingLocked(ev.Path)
	switch ev.Op {
	case "move":
		// Only main has move events: a move on a branch is a delete of the old path plus a create of the new one.
		own := w.isOwnMoveLocked(ev.Path)
		w.mu.Unlock()
		if !own {
			w.refreshWant.Store(true)
		}
		return
	case "delete":
		w.noteForeignLocked(ev, pending)
		w.mu.Unlock()
	default:
		rec := w.state.Own[ev.Path]
		if rec != nil && ev.VersionID != "" && rec.has(ev.VersionID) {
			rec.Confirmed = true
			// A version written here is not necessarily what the tree holds: the event of a rollback to that version
			// carries the same id.
			if n := w.lookupLocked(ev.Path); n != nil && unquote(n.ETag) == ev.VersionID {
				w.mu.Unlock()
				return
			}
		} else {
			w.noteForeignLocked(ev, pending)
		}
		w.mu.Unlock()
	}
	if !pending {
		w.refreshPath(ev.Path)
	}
}

// noteForeignLocked handles another writer's write to this path. The change feed is in commit order, so our write was
// overwritten only if it appears before this event; otherwise we overwrote theirs and the report belongs to their
// drain. With writes to the path still pending, our content is about to be written again, so nothing is lost either.
func (w *Workspace) noteForeignLocked(ev *api.Change, pending bool) {
	rec := w.state.Own[ev.Path]
	if rec == nil || !rec.Confirmed || pending {
		return
	}
	rec.Confirmed = false
	o := Overwrite{
		Path: ev.Path, OwnSHA: rec.SHA, By: ev.VersionID, Op: ev.Op, Seq: ev.Seq,
		At: time.Now().UTC().Format(time.RFC3339),
	}
	if len(rec.ETags) > 0 {
		o.OwnETag = rec.ETags[len(rec.ETags)-1]
	}
	if err := appendOverwrite(w.cfg.StateDir, o); err != nil {
		logx.Printf("recording the overwrite failed: %v", err)
	}
	logx.Printf("%s was overwritten by another write", ev.Path)
}

func (w *Workspace) isOwnMoveLocked(p string) bool {
	keep := w.ownMoves[:0]
	found := false
	for _, m := range w.ownMoves {
		if time.Since(m.at) > time.Minute {
			continue
		}
		keep = append(keep, m)
		if pathkey.Within(p, m.path) {
			found = true
		}
	}
	w.ownMoves = keep
	return found
}

func (w *Workspace) flushDeferred() {
	w.feedMu.Lock()
	defer w.feedMu.Unlock()
	w.mu.Lock()
	list := w.deferred
	w.deferred = nil
	w.mu.Unlock()
	for i := range list {
		w.applyEvent(&list[i])
	}
}

// refreshPath fetches the latest metadata of a path. Change events carry neither size nor the executable bit.
func (w *Workspace) refreshPath(p string) {
	if w.headless {
		return
	}
	ctx, cancel := context.WithTimeout(w.ctx, 30*time.Second)
	defer cancel()
	tn, err := w.api.StatTree(ctx, w.space, w.brch, p)
	w.mu.Lock()
	if w.pendingLocked(p) {
		w.mu.Unlock()
		return
	}
	switch {
	case err == nil:
		if n := w.lookupLocked(p); n == nil || !n.dirty {
			if tn.Name == "" {
				_, tn.Name = pathkey.Split(p)
			}
			if tn.Kind == "dir" && n != nil && n.Kind == KindDir {
				break
			}
			w.upsertLocked(tn)
		}
	case api.StatusOf(err) == http.StatusNotFound:
		if n := w.lookupLocked(p); n != nil && !n.dirty && n != w.root {
			w.removeLocked(n)
		}
	default:
		w.mu.Unlock()
		logx.Printf("refreshing the path failed: %v", err)
		w.refreshWant.Store(true)
		return
	}
	w.mu.Unlock()
	if w.OnRemoteChange != nil {
		w.OnRemoteChange(p)
	}
}

// catchUp reads the change feed synchronously up to its head.
func (w *Workspace) catchUp(ctx context.Context) error {
	for {
		w.mu.Lock()
		cursor := w.state.Cursor
		w.mu.Unlock()
		start := time.Now()
		page, err := w.api.Changes(ctx, w.space, w.brch, cursor, 0)
		if err != nil {
			return err
		}
		if err := w.applyPage(cursor, start, page); err != nil {
			return err
		}
		if !page.HasMore {
			return nil
		}
	}
}

type revalCall struct{ done chan struct{} }

// revalidate implements close-to-open: it catches up on the change feed before a file is opened. While the long poll is
// healthy, events arrive first; this covers the window where another machine finishes a drain and this one opens
// immediately. Concurrent opens share one request. When the network is down the cache is used.
func (w *Workspace) revalidate(ctx context.Context) {
	ttl := w.cfg.RevalidateTTL
	if ttl > 0 && time.Since(time.Unix(0, w.lastSync.Load())) < ttl {
		return
	}
	// While offline, do not make every open and every lookup of a missing path wait for a timeout.
	if time.Since(time.Unix(0, w.lastRevalFail.Load())) < 5*time.Second {
		return
	}
	w.revalMu.Lock()
	if c := w.revalCall; c != nil {
		w.revalMu.Unlock()
		select {
		case <-c.done:
		case <-ctx.Done():
		}
		return
	}
	c := &revalCall{done: make(chan struct{})}
	w.revalCall = c
	w.revalMu.Unlock()
	cctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	err := w.catchUp(cctx)
	cancel()
	w.revalMu.Lock()
	w.revalCall = nil
	w.revalMu.Unlock()
	close(c.done)
	if err != nil {
		w.lastRevalFail.Store(time.Now().UnixNano())
	}
	if api.CodeOf(err) == "cursor_expired" {
		// A rollback writes no per-path events, and the long poll may still be parked. This open must see the
		// rolled-back content, so the tree is reread synchronously here.
		cctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		err := w.RefreshTree(cctx)
		cancel()
		if err != nil {
			w.refreshWant.Store(true)
		}
	}
}

// Revalidate is revalidate for directory listings: readdir must also see paths another machine has just written.
func (w *Workspace) Revalidate(ctx context.Context) { w.revalidate(ctx) }

func appendOverwrite(stateDir string, o Overwrite) error {
	b, _ := json.Marshal(o)
	f, err := os.OpenFile(filepath.Join(stateDir, "journal", "overwritten.jsonl"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err := f.Write(append(b, '\n')); err != nil {
		return err
	}
	return f.Sync()
}

// ReadOverwrites reads the overwrite records not yet acknowledged.
func ReadOverwrites(stateDir string) ([]Overwrite, error) {
	b, err := os.ReadFile(filepath.Join(stateDir, "journal", "overwritten.jsonl"))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var out []Overwrite
	for _, l := range strings.Split(string(b), "\n") {
		if l == "" {
			continue
		}
		var o Overwrite
		if json.Unmarshal([]byte(l), &o) == nil {
			out = append(out, o)
		}
	}
	return out, nil
}
