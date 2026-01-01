// Package cache is the content-addressed local cache shared by mount, sync and the upload journal.
//
// objects/<sha256> holds whole contents, etags/<sha(etag)> maps an ETag to its content, and chunks/ holds the parts of
// large files read on demand. An ETag is an immutable version id, so a mapping never goes stale.
package cache

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"time"
)

// ChunkSize is the granularity of on-demand reads of large files.
const ChunkSize = 4 << 20

// Store is a cache directory.
type Store struct {
	dir string
	mu  sync.Mutex
	// pins counts objects still referenced by the upload journal; eviction skips them.
	pins map[string]int
}

// Open opens the cache in dir.
func Open(dir string) (*Store, error) {
	for _, d := range []string{"objects", "etags", "chunks", "tmp"} {
		if err := os.MkdirAll(filepath.Join(dir, d), 0o700); err != nil {
			return nil, err
		}
	}
	// Anything left in tmp is an unfinished write from a previous run.
	old, _ := filepath.Glob(filepath.Join(dir, "tmp", "*"))
	for _, p := range old {
		os.Remove(p)
	}
	return &Store{dir: dir, pins: map[string]int{}}, nil
}

// ObjectPath returns the path of an object, which may not exist.
func (s *Store) ObjectPath(sha string) string { return filepath.Join(s.dir, "objects", sha) }

// Has reports whether the whole object is present locally.
func (s *Store) Has(sha string) bool {
	if sha == "" {
		return false
	}
	_, err := os.Stat(s.ObjectPath(sha))
	return err == nil
}

// Pin adds a reference that keeps the object from eviction.
func (s *Store) Pin(sha string) {
	s.mu.Lock()
	s.pins[sha]++
	s.mu.Unlock()
}

// Unpin drops a reference added by Pin.
func (s *Store) Unpin(sha string) {
	s.mu.Lock()
	if s.pins[sha]--; s.pins[sha] <= 0 {
		delete(s.pins, sha)
	}
	s.mu.Unlock()
}

// Ingest stores r as an object and returns its sha256 and length. With durable set it returns only after fsync.
func (s *Store) Ingest(r io.Reader, durable bool) (string, int64, error) {
	tmp, err := os.CreateTemp(filepath.Join(s.dir, "tmp"), "in-*")
	if err != nil {
		return "", 0, err
	}
	defer os.Remove(tmp.Name())
	defer tmp.Close()
	h := sha256.New()
	n, err := io.Copy(tmp, io.TeeReader(r, h))
	if err != nil {
		return "", 0, err
	}
	sha := hex.EncodeToString(h.Sum(nil))
	if durable {
		if err := tmp.Sync(); err != nil {
			return "", 0, err
		}
	}
	dst := s.ObjectPath(sha)
	if _, err := os.Stat(dst); err == nil {
		// Same content. A cached object may have been downloaded without fsync, so sync it here.
		if durable {
			if f, err := os.Open(dst); err == nil {
				f.Sync()
				f.Close()
			}
		}
		return sha, n, nil
	}
	if err := os.Chmod(tmp.Name(), 0o400); err != nil {
		return "", 0, err
	}
	if err := os.Rename(tmp.Name(), dst); err != nil {
		return "", 0, err
	}
	if durable {
		syncDir(filepath.Dir(dst))
	}
	return sha, n, nil
}

func syncDir(p string) {
	if d, err := os.Open(p); err == nil {
		d.Sync()
		d.Close()
	}
}

func etagKey(etag string) string {
	h := sha256.Sum256([]byte(etag))
	return hex.EncodeToString(h[:])
}

// MapETag records the content an ETag refers to.
func (s *Store) MapETag(etag, sha string) {
	if etag == "" || sha == "" {
		return
	}
	p := filepath.Join(s.dir, "etags", etagKey(etag))
	tmp := p + ".tmp"
	if os.WriteFile(tmp, []byte(sha), 0o600) == nil {
		os.Rename(tmp, p)
	}
}

// ByETag returns the sha256 of the content an ETag refers to, or "" when the content is not local.
func (s *Store) ByETag(etag string) string {
	if etag == "" {
		return ""
	}
	b, err := os.ReadFile(filepath.Join(s.dir, "etags", etagKey(etag)))
	if err != nil {
		return ""
	}
	if sha := string(b); s.Has(sha) {
		return sha
	}
	return ""
}

// Partial is a large file being read on demand.
type Partial struct {
	f    *os.File
	mapF string
	size int64
	mu   sync.Mutex
	have map[int64]bool
}

// OpenPartial opens or creates the sparse file for etag.
func (s *Store) OpenPartial(etag string, size int64) (*Partial, error) {
	base := filepath.Join(s.dir, "chunks", etagKey(etag))
	f, err := os.OpenFile(base+".data", os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := f.Truncate(size); err != nil {
		f.Close()
		return nil, err
	}
	p := &Partial{f: f, mapF: base + ".map", size: size, have: map[int64]bool{}}
	if b, err := os.ReadFile(p.mapF); err == nil {
		for i, c := range b {
			if c == 1 {
				p.have[int64(i)] = true
			}
		}
	}
	return p, nil
}

// Has reports whether chunk i has been fetched.
func (p *Partial) Has(i int64) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.have[i]
}

// Fill writes chunk i.
func (p *Partial) Fill(i int64, b []byte) error {
	if _, err := p.f.WriteAt(b, i*ChunkSize); err != nil {
		return err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.have[i] = true
	n := (p.size + ChunkSize - 1) / ChunkSize
	bm := make([]byte, n)
	for k := range p.have {
		bm[k] = 1
	}
	return os.WriteFile(p.mapF, bm, 0o600)
}

// ReadAt reads from the chunks already fetched.
func (p *Partial) ReadAt(b []byte, off int64) (int, error) { return p.f.ReadAt(b, off) }

// Close closes the file.
func (p *Partial) Close() error { return p.f.Close() }

// Evict removes the least recently written objects until the cache is below limit, skipping pinned objects.
func (s *Store) Evict(limit int64) error {
	type item struct {
		p    string
		sha  string
		size int64
		at   time.Time
	}
	var all []item
	var total int64
	ents, err := os.ReadDir(filepath.Join(s.dir, "objects"))
	if err != nil {
		return err
	}
	for _, e := range ents {
		fi, err := e.Info()
		if err != nil {
			continue
		}
		all = append(all, item{p: s.ObjectPath(e.Name()), sha: e.Name(), size: fi.Size(), at: fi.ModTime()})
		total += fi.Size()
	}
	if total <= limit {
		return nil
	}
	sort.Slice(all, func(a, b int) bool { return all[a].at.Before(all[b].at) })
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, it := range all {
		if total <= limit {
			break
		}
		if s.pins[it.sha] > 0 {
			continue
		}
		if err := os.Remove(it.p); err != nil && !errors.Is(err, os.ErrNotExist) {
			return fmt.Errorf("evict: %w", err)
		}
		total -= it.size
	}
	return nil
}
