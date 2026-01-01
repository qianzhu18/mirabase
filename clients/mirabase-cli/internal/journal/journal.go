// Package journal is the local write journal shared by mount, sync and drain.
//
// Each line is one record prefixed by its CRC32. The process can be killed at any time: recovery truncates a partial
// last line, and every fsynced record is read back. A record is on disk before the call returns to the writer, which is
// what makes fsync a guarantee of local durability.
package journal

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"hash/crc32"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
)

// Kinds of Op.
const (
	OpPut     = "put"
	OpDelete  = "delete"
	OpMkdir   = "mkdir"
	OpRename  = "rename"
	OpSymlink = "symlink"
	OpChmod   = "chmod"
)

// Op is one write waiting to be uploaded.
type Op struct {
	Seq       uint64 `json:"seq"`
	Kind      string `json:"op"`
	Path      string `json:"path"`
	To        string `json:"to,omitempty"`
	SHA256    string `json:"sha256,omitempty"`
	Size      int64  `json:"size,omitempty"`
	Mode      uint32 `json:"mode,omitempty"`
	Target    string `json:"target,omitempty"`
	Replace   bool   `json:"replace,omitempty"`
	Recursive bool   `json:"recursive,omitempty"`
	// Created means the server did not have this path when the write was made, so a delete that follows cancels it
	// outright.
	Created bool `json:"created,omitempty"`
}

type record struct {
	K      string `json:"k"`
	Op     *Op    `json:"o,omitempty"`
	Seq    uint64 `json:"s,omitempty"`
	Reason string `json:"r,omitempty"`
}

// Failure is a write whose upload was abandoned.
type Failure struct {
	Op     Op     `json:"op"`
	Reason string `json:"reason"`
}

// Journal is an open journal.
type Journal struct {
	mu   sync.Mutex
	dir  string
	f    *os.File
	next uint64
	size int64
	open map[uint64]*Op
}

const fileName = "wal.log"

// Open opens the journal, recovers it and returns the pending operations ordered by Seq.
func Open(dir string) (*Journal, []*Op, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, nil, err
	}
	j := &Journal{dir: dir, next: 1, open: map[uint64]*Op{}}
	p := filepath.Join(dir, fileName)
	good, err := j.replay(p)
	if err != nil {
		return nil, nil, err
	}
	f, err := os.OpenFile(p, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, nil, err
	}
	if err := f.Truncate(good); err != nil {
		f.Close()
		return nil, nil, err
	}
	if _, err := f.Seek(good, 0); err != nil {
		f.Close()
		return nil, nil, err
	}
	j.f = f
	j.size = good
	if err := j.compactLocked(); err != nil {
		return nil, nil, err
	}
	return j, j.pendingLocked(), nil
}

// ReadPending returns the pending operations without modifying the file.
func ReadPending(dir string) ([]*Op, error) {
	j := &Journal{dir: dir, next: 1, open: map[uint64]*Op{}}
	if _, err := j.replay(filepath.Join(dir, fileName)); err != nil {
		return nil, err
	}
	return j.pendingLocked(), nil
}

func (j *Journal) replay(p string) (int64, error) {
	f, err := os.Open(p)
	if errors.Is(err, os.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	defer f.Close()
	r := bufio.NewReaderSize(f, 1<<20)
	var good int64
	for {
		line, err := r.ReadBytes('\n')
		if err != nil {
			// No newline: an unfinished partial line.
			return good, nil
		}
		rec, ok := decode(line)
		if !ok {
			return good, nil
		}
		good += int64(len(line))
		switch rec.K {
		case "op":
			j.open[rec.Op.Seq] = rec.Op
			if rec.Op.Seq >= j.next {
				j.next = rec.Op.Seq + 1
			}
		case "seq":
			if rec.Seq >= j.next {
				j.next = rec.Seq
			}
		case "ack", "cancel", "fail":
			delete(j.open, rec.Seq)
		}
	}
}

func decode(line []byte) (*record, bool) {
	s := strings.TrimSuffix(string(line), "\n")
	if len(s) < 9 || s[8] != ' ' {
		return nil, false
	}
	var sum uint32
	if _, err := fmt.Sscanf(s[:8], "%08x", &sum); err != nil {
		return nil, false
	}
	if crc32.ChecksumIEEE([]byte(s[9:])) != sum {
		return nil, false
	}
	var rec record
	if err := json.Unmarshal([]byte(s[9:]), &rec); err != nil {
		return nil, false
	}
	return &rec, true
}

func encode(rec record) []byte {
	b, _ := json.Marshal(rec)
	return []byte(fmt.Sprintf("%08x %s\n", crc32.ChecksumIEEE(b), b))
}

func (j *Journal) pendingLocked() []*Op {
	out := make([]*Op, 0, len(j.open))
	for _, o := range j.open {
		out = append(out, o)
	}
	sort.Slice(out, func(a, b int) bool { return out[a].Seq < out[b].Seq })
	return out
}

func (j *Journal) write(rec record) error {
	b := encode(rec)
	if _, err := j.f.Write(b); err != nil {
		return err
	}
	j.size += int64(len(b))
	return j.f.Sync()
}

// Append assigns a Seq to op and writes it durably.
func (j *Journal) Append(op *Op) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	op.Seq = j.next
	if err := j.write(record{K: "op", Op: op}); err != nil {
		return err
	}
	j.next++
	j.open[op.Seq] = op
	return nil
}

// Ack records that an operation was uploaded.
func (j *Journal) Ack(seq uint64) error { return j.finish("ack", seq, "") }

// Cancel records that an operation was cancelled by a later write.
func (j *Journal) Cancel(seq uint64) error { return j.finish("cancel", seq, "") }

func (j *Journal) finish(kind string, seq uint64, reason string) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	if err := j.write(record{K: kind, Seq: seq, Reason: reason}); err != nil {
		return err
	}
	delete(j.open, seq)
	if j.size > 1<<20 {
		return j.compactLocked()
	}
	return nil
}

// Fail moves an operation to the failure list, where it stays until drain reports it.
func (j *Journal) Fail(op *Op, reason string) error {
	b, _ := json.Marshal(Failure{Op: *op, Reason: reason})
	f, err := os.OpenFile(filepath.Join(j.dir, "failed.jsonl"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	_, werr := f.Write(append(b, '\n'))
	serr := f.Sync()
	f.Close()
	if werr != nil {
		return werr
	}
	if serr != nil {
		return serr
	}
	return j.finish("fail", op.Seq, reason)
}

// Failures reads the failure list.
func Failures(dir string) ([]Failure, error) {
	b, err := os.ReadFile(filepath.Join(dir, "failed.jsonl"))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var out []Failure
	for _, l := range strings.Split(string(b), "\n") {
		if l == "" {
			continue
		}
		var x Failure
		if json.Unmarshal([]byte(l), &x) == nil {
			out = append(out, x)
		}
	}
	return out, nil
}

// compactLocked rewrites the journal with only the unfinished operations and the next sequence number. The sequence
// must never go backwards: it is part of the idempotency key, and a reused number would match a receipt from the last
// 24 hours.
func (j *Journal) compactLocked() error {
	tmp := filepath.Join(j.dir, fileName+".tmp")
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	b := encode(record{K: "seq", Seq: j.next})
	n := int64(len(b))
	if _, err := f.Write(b); err != nil {
		f.Close()
		return err
	}
	for _, op := range j.pendingLocked() {
		b := encode(record{K: "op", Op: op})
		if _, err := f.Write(b); err != nil {
			f.Close()
			return err
		}
		n += int64(len(b))
	}
	if err := f.Sync(); err != nil {
		f.Close()
		return err
	}
	f.Close()
	if err := os.Rename(tmp, filepath.Join(j.dir, fileName)); err != nil {
		return err
	}
	if d, err := os.Open(j.dir); err == nil {
		d.Sync()
		d.Close()
	}
	nf, err := os.OpenFile(filepath.Join(j.dir, fileName), os.O_RDWR, 0o600)
	if err != nil {
		return err
	}
	if _, err := nf.Seek(0, 2); err != nil {
		nf.Close()
		return err
	}
	j.f.Close()
	j.f = nf
	j.size = n
	return nil
}

// Close closes the journal file.
func (j *Journal) Close() error {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.f.Close()
}
