package workspace

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/journal"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/logx"
)

// DrainRequest is the request drain sends to the long-running process.
type DrainRequest struct {
	Cmd       string `json:"cmd"`
	TimeoutMs int64  `json:"timeout_ms"`
	Ack       bool   `json:"ack"`
}

// DrainResult is the result of a drain.
type DrainResult struct {
	Pending     int               `json:"pending"`
	TimedOut    bool              `json:"timed_out,omitempty"`
	Blocked     string            `json:"blocked,omitempty"`
	FeedError   string            `json:"feed_error,omitempty"`
	Failed      []journal.Failure `json:"failed,omitempty"`
	Overwritten []Overwrite       `json:"overwritten,omitempty"`
	Conflicts   []Conflict        `json:"conflicts,omitempty"`
}

func socketPath(stateDir string) string { return filepath.Join(stateDir, "ctl.sock") }

func (w *Workspace) serveCtl() error {
	p := socketPath(w.cfg.StateDir)
	os.Remove(p)
	ln, err := net.Listen("unix", p)
	if err != nil {
		return err
	}
	w.ln = ln
	w.wg.Add(1)
	go func() {
		defer w.wg.Done()
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go w.handleCtl(c)
		}
	}()
	return nil
}

func (w *Workspace) handleCtl(c net.Conn) {
	defer c.Close()
	var req DrainRequest
	if err := json.NewDecoder(c).Decode(&req); err != nil || req.Cmd != "drain" {
		return
	}
	ctx := w.ctx
	if req.TimeoutMs > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, time.Duration(req.TimeoutMs)*time.Millisecond)
		defer cancel()
	}
	res := w.Drain(ctx, req.Ack)
	_ = json.NewEncoder(c).Encode(res)
}

// DialDrain asks the long-running process to drain.
func DialDrain(stateDir string, req DrainRequest) (*DrainResult, error) {
	c, err := net.Dial("unix", socketPath(stateDir))
	if err != nil {
		return nil, err
	}
	defer c.Close()
	if err := json.NewEncoder(c).Encode(req); err != nil {
		return nil, err
	}
	var res DrainResult
	if err := json.NewDecoder(c).Decode(&res); err != nil {
		return nil, err
	}
	return &res, nil
}

// Drain waits until every local write is uploaded, then reads the change feed to its head to detect whether this
// machine's writes were overwritten.
func (w *Workspace) Drain(ctx context.Context, ack bool) DrainResult {
	w.hurry.Add(1)
	defer w.hurry.Add(-1)
	w.FlushDirty()
	if w.BeforeDrain != nil {
		w.BeforeDrain(ctx)
	}
	// An authentication failure from an earlier round does not count: drain reports the outcome of this retry,
	// otherwise it could never finish after the key is replaced.
	w.mu.Lock()
	w.authHeld = false
	w.mu.Unlock()
	select {
	case w.kick <- struct{}{}:
	default:
	}
	var res DrainResult
	stop := context.AfterFunc(ctx, func() {
		w.mu.Lock()
		w.cond.Broadcast()
		w.mu.Unlock()
	})
	defer stop()
	w.mu.Lock()
	for len(w.queue) > 0 && ctx.Err() == nil {
		if w.authHeld {
			res.Blocked = "authentication failed; writes stay in the local journal, rerun with a valid key: " + w.lastErr.Error()
			break
		}
		w.cond.Wait()
	}
	res.Pending = len(w.queue)
	if res.Pending > 0 && res.Blocked == "" {
		res.TimedOut = true
		if w.lastErr != nil {
			res.Blocked = "last failure: " + w.lastErr.Error()
		}
	}
	w.mu.Unlock()
	w.flushDeferred()
	if res.Pending == 0 {
		cctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		if err := w.catchUp(cctx); err != nil {
			res.FeedError = logx.Redact(err.Error())
			if api.StatusOf(err) == http.StatusUnauthorized {
				res.Blocked = res.FeedError
			}
		}
		cancel()
		w.flushDeferred()
	}
	res.Failed, _ = journal.Failures(w.journalDir())
	res.Overwritten, _ = ReadOverwrites(w.cfg.StateDir)
	res.Conflicts, _ = ReadConflicts(w.cfg.StateDir)
	if ack {
		w.ackReports()
	}
	return res
}

// ackReports moves the reported lists aside. The old files are kept so their contents can still be inspected.
func (w *Workspace) ackReports() {
	d := w.journalDir()
	for _, name := range []string{"failed.jsonl", "overwritten.jsonl", conflictsFile} {
		p := filepath.Join(d, name)
		b, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		f, err := os.OpenFile(p+".acked", os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
		if err != nil {
			continue
		}
		f.Write(b)
		f.Close()
		os.Remove(p)
	}
	w.mu.Lock()
	w.failed = 0
	w.mu.Unlock()
}
