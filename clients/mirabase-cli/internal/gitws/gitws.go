// Package gitws implements mirabase git. The server stores only opaque objects; all the logic is here.
package gitws

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/logx"
)

// ObjectChunk is the size limit of one object; a larger bundle is split across several objects.
const ObjectChunk = 16 << 20

// Bundle is one link of the bundle chain.
type Bundle struct {
	Objects []string `json:"objects"`
	Size    int64    `json:"size"`
	SHA256  string   `json:"sha256"`
}

// OverlayEntry is one entry of the overlay manifest.
type OverlayEntry struct {
	Path       string `json:"path"`
	Op         string `json:"op"` // file、symlink、delete
	Mode       uint32 `json:"mode,omitempty"`
	SHA256     string `json:"sha256,omitempty"`
	Size       int64  `json:"size,omitempty"`
	LinkTarget string `json:"link_target,omitempty"`
}

// Overlay is the working tree changes. The contents are a tar stored as a chain of objects.
type Overlay struct {
	Objects []string       `json:"objects"`
	Size    int64          `json:"size"`
	SHA256  string         `json:"sha256"`
	Entries []OverlayEntry `json:"entries"`
}

// State is the git field of a checkpoint.
type State struct {
	Version        int               `json:"version"`
	Head           string            `json:"head"`
	Ref            string            `json:"ref"`
	RemoteURL      string            `json:"remote_url,omitempty"`
	Refs           map[string]string `json:"refs"`
	Bundles        []Bundle          `json:"bundles"`
	Overlay        Overlay           `json:"overlay"`
	WorktreeSHA256 string            `json:"worktree_sha256"`
	IncludeIgnored bool              `json:"include_ignored,omitempty"`
}

// Client is the context of one operation.
type Client struct {
	API    *api.Client
	Space  string
	Branch string
}

// git runs one git command with the API key removed from the environment: hooks and credential helpers must not see it.
func git(ctx context.Context, dir string, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = dir
	cmd.Env = cleanEnv()
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		return out, fmt.Errorf("git %s: %w: %s", args[0], err, logx.Redact(strings.TrimSpace(stderr.String())))
	}
	return out, nil
}

func cleanEnv() []string {
	var env []string
	for _, kv := range os.Environ() {
		if strings.HasPrefix(kv, "MIRABASE_API_KEY=") {
			continue
		}
		env = append(env, kv)
	}
	// Callers match on git's error text, so the locale is fixed.
	return append(env, "LC_ALL=C")
}

func gitLine(ctx context.Context, dir string, args ...string) (string, error) {
	b, err := git(ctx, dir, args...)
	return strings.TrimSpace(string(b)), err
}

func splitZ(b []byte) []string {
	var out []string
	for _, s := range strings.Split(string(b), "\x00") {
		if s != "" {
			out = append(out, s)
		}
	}
	return out
}

// StripCredentials removes credentials from a remote URL.
func StripCredentials(raw string) string {
	if raw == "" {
		return ""
	}
	if u, err := url.Parse(raw); err == nil && u.Scheme != "" && u.Host != "" {
		if u.Scheme == "ssh" && u.User != nil {
			u.User = url.User(u.User.Username())
		} else {
			u.User = nil
		}
		q := u.Query()
		changed := false
		for k := range q {
			if regexp.MustCompile(`(?i)token|secret|password|key`).MatchString(k) {
				q.Del(k)
				changed = true
			}
		}
		if changed {
			u.RawQuery = q.Encode()
		}
		return u.String()
	}
	return raw
}

func isSecretFile(rel string) bool {
	base := filepath.Base(rel)
	if base == ".env" {
		return true
	}
	return strings.HasPrefix(base, ".env.") && base != ".env.example" && base != ".env.sample" && base != ".env.template"
}

// listFiles returns the working tree paths to save: tracked files and untracked files that are not ignored.
func listFiles(ctx context.Context, dir string, includeIgnored bool) ([]string, []string, error) {
	tracked, err := git(ctx, dir, "ls-files", "-z", "--cached")
	if err != nil {
		return nil, nil, err
	}
	others, err := git(ctx, dir, "ls-files", "-z", "--others", "--exclude-standard")
	if err != nil {
		return nil, nil, err
	}
	var untracked, skipped []string
	for _, p := range splitZ(others) {
		if strings.HasSuffix(p, "/") {
			// An untracked nested repository: git lists only the directory, and its contents belong to another
			// repository.
			continue
		}
		if !includeIgnored && isSecretFile(p) {
			skipped = append(skipped, p)
			continue
		}
		untracked = append(untracked, p)
	}
	if includeIgnored {
		ig, err := git(ctx, dir, "ls-files", "-z", "--others", "--ignored", "--exclude-standard")
		if err != nil {
			return nil, nil, err
		}
		for _, p := range splitZ(ig) {
			if !strings.HasSuffix(p, "/") {
				untracked = append(untracked, p)
			}
		}
	}
	return append(splitZ(tracked), untracked...), skipped, nil
}

// worktreeHash is a deterministic digest of the working tree: path, type, executable bit and content.
func worktreeHash(dir string, files []string) (string, error) {
	sort.Strings(files)
	h := sha256.New()
	seen := map[string]bool{}
	for _, rel := range files {
		if seen[rel] {
			continue
		}
		seen[rel] = true
		abs := filepath.Join(dir, rel)
		fi, err := os.Lstat(abs)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return "", err
		}
		switch {
		case fi.Mode()&os.ModeSymlink != 0:
			t, err := os.Readlink(abs)
			if err != nil {
				return "", err
			}
			fmt.Fprintf(h, "l\x00%s\x00%s\x00", rel, t)
		case fi.IsDir():
			// A submodule gitlink: its contents are not in this repository.
			fmt.Fprintf(h, "d\x00%s\x00", rel)
		default:
			f, err := os.Open(abs)
			if err != nil {
				return "", err
			}
			c := sha256.New()
			_, err = io.Copy(c, f)
			f.Close()
			if err != nil {
				return "", err
			}
			ex := "x"
			if fi.Mode()&0o111 == 0 {
				ex = "-"
			}
			fmt.Fprintf(h, "f\x00%s\x00%s\x00%s\x00", rel, ex, hex.EncodeToString(c.Sum(nil)))
		}
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func (c *Client) putObjects(ctx context.Context, p string) (*Bundle, error) {
	f, err := os.Open(p)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	whole := sha256.New()
	out := &Bundle{}
	buf := make([]byte, ObjectChunk)
	for {
		n, err := io.ReadFull(f, buf)
		if n > 0 {
			whole.Write(buf[:n])
			out.Size += int64(n)
			sum := sha256.Sum256(buf[:n])
			sha := hex.EncodeToString(sum[:])
			ok, herr := c.API.HasObject(ctx, c.Space, c.Branch, sha)
			if herr != nil {
				return nil, herr
			}
			if !ok {
				if perr := c.putObject(ctx, sha, buf[:n]); perr != nil {
					return nil, perr
				}
			}
			out.Objects = append(out.Objects, sha)
		}
		if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			break
		}
		if err != nil {
			return nil, err
		}
	}
	out.SHA256 = hex.EncodeToString(whole.Sum(nil))
	return out, nil
}

func (c *Client) putObject(ctx context.Context, sha string, b []byte) error {
	var err error
	for i := range 4 {
		if i > 0 {
			time.Sleep(time.Duration(i) * time.Second)
		}
		err = c.API.PutObject(ctx, c.Space, c.Branch, sha, bytes.NewReader(b), int64(len(b)))
		if err == nil || !api.Retryable(err) {
			return err
		}
	}
	return err
}

func (c *Client) getObjects(ctx context.Context, objects []string, want string, dst string) error {
	f, err := os.Create(dst)
	if err != nil {
		return err
	}
	defer f.Close()
	h := sha256.New()
	for _, sha := range objects {
		r, _, err := c.API.GetObject(ctx, c.Space, c.Branch, sha)
		if err != nil {
			return err
		}
		part := sha256.New()
		_, err = io.Copy(io.MultiWriter(f, h, part), r)
		r.Close()
		if err != nil {
			return err
		}
		if hex.EncodeToString(part.Sum(nil)) != sha {
			return fmt.Errorf("object %s failed verification", sha)
		}
	}
	if want != "" && hex.EncodeToString(h.Sum(nil)) != want {
		return errors.New("object chain failed verification")
	}
	return nil
}

// latest returns the most recent checkpoint of this branch that carries a git field; incremental bundles chain onto it.
// The list is newest first.
func (c *Client) latest(ctx context.Context) (*State, error) {
	list, err := c.API.ListCheckpoints(ctx, c.Space, c.Branch)
	if err != nil {
		return nil, err
	}
	for i := range list {
		if len(list[i].Git) == 0 {
			continue
		}
		var st State
		if err := json.Unmarshal(list[i].Git, &st); err != nil {
			return nil, err
		}
		return &st, nil
	}
	return nil, nil
}

func refs(ctx context.Context, dir string) (map[string]string, error) {
	b, err := git(ctx, dir, "for-each-ref", "--format=%(objectname) %(refname)")
	if err != nil {
		return nil, err
	}
	out := map[string]string{}
	for _, l := range strings.Split(strings.TrimSpace(string(b)), "\n") {
		if sha, ref, ok := strings.Cut(l, " "); ok {
			out[ref] = sha
		}
	}
	return out, nil
}

// SaveOptions are the options of git save.
type SaveOptions struct {
	Name           string
	IncludeIgnored bool
}

// Save stores a checkpoint.
func (c *Client) Save(ctx context.Context, repo string, o SaveOptions) (*api.Checkpoint, *State, error) {
	top, err := gitLine(ctx, repo, "rev-parse", "--show-toplevel")
	if err != nil {
		return nil, nil, err
	}
	if sh, _ := gitLine(ctx, top, "rev-parse", "--is-shallow-repository"); sh == "true" {
		return nil, nil, errors.New("a shallow clone cannot produce a complete bundle; run git fetch --unshallow first")
	}
	st := &State{Version: 1, IncludeIgnored: o.IncludeIgnored}
	st.Head, _ = gitLine(ctx, top, "rev-parse", "--verify", "-q", "HEAD")
	st.Ref, _ = gitLine(ctx, top, "symbolic-ref", "-q", "HEAD")
	if u, err := gitLine(ctx, top, "remote", "get-url", "origin"); err == nil {
		st.RemoteURL = StripCredentials(u)
	}
	if st.Refs, err = refs(ctx, top); err != nil {
		return nil, nil, err
	}
	prev, err := c.latest(ctx)
	if err != nil {
		return nil, nil, err
	}
	if prev != nil {
		st.Bundles = prev.Bundles
	}
	tmp, err := os.MkdirTemp("", "mirabase-git-*")
	if err != nil {
		return nil, nil, err
	}
	defer os.RemoveAll(tmp)
	if b, err := c.bundle(ctx, top, tmp, st, prev); err != nil {
		return nil, nil, err
	} else if b != nil {
		st.Bundles = append(st.Bundles[:len(st.Bundles):len(st.Bundles)], *b)
	}
	if err := c.overlay(ctx, top, tmp, st, o.IncludeIgnored); err != nil {
		return nil, nil, err
	}
	files, skipped, err := listFiles(ctx, top, o.IncludeIgnored)
	if err != nil {
		return nil, nil, err
	}
	for _, s := range skipped {
		logx.Printf("not saved: %s looks like a secrets file; pass --include-ignored to include it", s)
	}
	if st.WorktreeSHA256, err = worktreeHash(top, files); err != nil {
		return nil, nil, err
	}
	name := o.Name
	if name == "" {
		name = "git-" + time.Now().UTC().Format("20060102T150405Z")
	}
	body, err := json.Marshal(st)
	if err != nil {
		return nil, nil, err
	}
	sum := sha256.Sum256(append([]byte(name+"\x00"), body...))
	cp, err := c.API.CreateCheckpoint(ctx, c.Space, c.Branch, name, st, "mb-git-"+hex.EncodeToString(sum[:8]))
	if err != nil {
		return nil, nil, err
	}
	return cp, st, nil
}

// bundle packs what was added since prev. It returns nil when there is nothing new.
func (c *Client) bundle(ctx context.Context, top, tmp string, st *State, prev *State) (*Bundle, error) {
	if len(st.Refs) == 0 && st.Head == "" {
		return nil, nil
	}
	args := []string{"bundle", "create", "-q", filepath.Join(tmp, "x.bundle"), "--all"}
	if st.Head != "" {
		// Commits on a detached HEAD are in no ref, so --all misses them.
		args = append(args, "HEAD")
	}
	var base []string
	if prev != nil {
		seen := map[string]bool{}
		for _, sha := range prev.Refs {
			if seen[sha] {
				continue
			}
			seen[sha] = true
			// After a history rewrite an old commit may have been garbage-collected; one that cannot be read cannot be
			// a boundary.
			if _, err := git(ctx, top, "cat-file", "-e", sha+"^{commit}"); err == nil {
				base = append(base, "^"+sha)
			}
		}
	}
	// Do not count commits first: with no new commits there may still be a new annotated tag, and the tag object exists
	// only in the bundle.
	args = append(args, base...)
	if _, err := git(ctx, top, args...); err != nil {
		if strings.Contains(err.Error(), "empty bundle") {
			return nil, nil
		}
		return nil, err
	}
	return c.putObjects(ctx, filepath.Join(tmp, "x.bundle"))
}

// overlay collects the working tree's differences from HEAD. The index is not saved separately.
func (c *Client) overlay(ctx context.Context, top, tmp string, st *State, includeIgnored bool) error {
	set := map[string]bool{}
	if st.Head != "" {
		b, err := git(ctx, top, "diff", "--name-only", "-z", "--no-renames", "--ignore-submodules=all", "HEAD")
		if err != nil {
			return err
		}
		for _, p := range splitZ(b) {
			set[p] = true
		}
	} else {
		b, err := git(ctx, top, "ls-files", "-z", "--cached")
		if err != nil {
			return err
		}
		for _, p := range splitZ(b) {
			set[p] = true
		}
	}
	b, err := git(ctx, top, "ls-files", "-z", "--others", "--exclude-standard")
	if err != nil {
		return err
	}
	for _, p := range splitZ(b) {
		if includeIgnored || !isSecretFile(p) {
			set[p] = true
		}
	}
	if includeIgnored {
		b, err := git(ctx, top, "ls-files", "-z", "--others", "--ignored", "--exclude-standard")
		if err != nil {
			return err
		}
		for _, p := range splitZ(b) {
			set[p] = true
		}
	}
	paths := make([]string, 0, len(set))
	for p := range set {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	tarPath := filepath.Join(tmp, "overlay.tar")
	f, err := os.Create(tarPath)
	if err != nil {
		return err
	}
	defer f.Close()
	tw := tar.NewWriter(f)
	for _, rel := range paths {
		abs := filepath.Join(top, rel)
		fi, err := os.Lstat(abs)
		if errors.Is(err, os.ErrNotExist) {
			st.Overlay.Entries = append(st.Overlay.Entries, OverlayEntry{Path: rel, Op: "delete"})
			continue
		}
		if err != nil {
			return err
		}
		switch {
		case fi.Mode()&os.ModeSymlink != 0:
			t, err := os.Readlink(abs)
			if err != nil {
				return err
			}
			st.Overlay.Entries = append(st.Overlay.Entries, OverlayEntry{Path: rel, Op: "symlink", LinkTarget: t})
		case fi.IsDir():
			logx.Printf("skipping submodule %s: submodule changes are not saved", rel)
		default:
			src, err := os.Open(abs)
			if err != nil {
				return err
			}
			hdr := &tar.Header{Name: rel, Size: fi.Size(), Mode: int64(fi.Mode().Perm()), Typeflag: tar.TypeReg}
			if err := tw.WriteHeader(hdr); err != nil {
				src.Close()
				return err
			}
			h := sha256.New()
			_, err = io.Copy(io.MultiWriter(tw, h), src)
			src.Close()
			if err != nil {
				return err
			}
			mode := uint32(0o644)
			if fi.Mode()&0o111 != 0 {
				mode = 0o755
			}
			st.Overlay.Entries = append(st.Overlay.Entries, OverlayEntry{
				Path: rel, Op: "file", Mode: mode, Size: fi.Size(), SHA256: hex.EncodeToString(h.Sum(nil)),
			})
		}
	}
	if err := tw.Close(); err != nil {
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	b2, err := c.putObjects(ctx, tarPath)
	if err != nil {
		return err
	}
	st.Overlay.Objects, st.Overlay.Size, st.Overlay.SHA256 = b2.Objects, b2.Size, b2.SHA256
	return nil
}

func (c *Client) find(ctx context.Context, checkpoint string) (*State, error) {
	cp, err := c.locate(ctx, checkpoint)
	if err != nil {
		return nil, err
	}
	if len(cp.Git) == 0 {
		return nil, errors.New("this checkpoint has no git field")
	}
	var st State
	if err := json.Unmarshal(cp.Git, &st); err != nil {
		return nil, err
	}
	if st.Version != 1 {
		return nil, fmt.Errorf("unknown git field version %d", st.Version)
	}
	return &st, nil
}

// locate finds a checkpoint. Without a branch it searches the whole Space by id, because a fresh sandbox knows only the
// checkpoint id. Names are not unique: a name that matches on several branches requires --branch.
func (c *Client) locate(ctx context.Context, checkpoint string) (*api.Checkpoint, error) {
	branches := []string{c.Branch}
	if c.Branch == "" {
		list, err := c.API.ListBranches(ctx, c.Space)
		if err != nil {
			return nil, err
		}
		branches = branches[:0]
		for _, b := range list {
			branches = append(branches, b.ID)
		}
	}
	var named []*api.Checkpoint
	for _, b := range branches {
		list, err := c.API.ListCheckpoints(ctx, c.Space, b)
		if err != nil {
			return nil, err
		}
		for i := range list {
			list[i].BranchID = b
			if list[i].ID == checkpoint {
				c.Branch = b
				return &list[i], nil
			}
			if list[i].Name == checkpoint {
				named = append(named, &list[i])
			}
		}
	}
	switch {
	case len(named) == 0:
		return nil, errors.New("checkpoint not found")
	case len(named) > 1 && c.Branch == "":
		return nil, errors.New("several branches have a checkpoint with this name; pass --branch")
	}
	c.Branch = named[0].BranchID
	return named[0], nil
}

// Restore fetches the bundle chain, checks out the ref, applies the overlay, then verifies HEAD and the working tree
// hash.
func (c *Client) Restore(ctx context.Context, checkpoint, dir string) (*State, error) {
	st, err := c.find(ctx, checkpoint)
	if err != nil {
		return nil, err
	}
	if err := c.restoreState(ctx, st, dir); err != nil {
		return nil, err
	}
	return st, nil
}

func (c *Client) restoreState(ctx context.Context, st *State, dir string) error {
	if ents, err := os.ReadDir(dir); err == nil && len(ents) > 0 {
		return fmt.Errorf("%s is not an empty directory", dir)
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return err
	}
	dir = abs
	if _, err := git(ctx, dir, "init", "-q"); err != nil {
		return err
	}
	tmp, err := os.MkdirTemp("", "mirabase-git-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	for i, b := range st.Bundles {
		p := filepath.Join(tmp, fmt.Sprintf("%d.bundle", i))
		if err := c.getObjects(ctx, b.Objects, b.SHA256, p); err != nil {
			return err
		}
		// unbundle adds objects without touching refs: refs inside a bundle are intermediate states, and st.Refs is
		// authoritative.
		if _, err := git(ctx, dir, "bundle", "unbundle", p); err != nil {
			return err
		}
	}
	for ref, sha := range st.Refs {
		// --create-reflog: without a reflog on refs/stash, git stash list shows nothing.
		if _, err := git(ctx, dir, "update-ref", "--create-reflog", ref, sha); err != nil {
			return err
		}
	}
	if st.RemoteURL != "" {
		if _, err := git(ctx, dir, "remote", "add", "origin", st.RemoteURL); err != nil {
			return err
		}
	}
	switch {
	case st.Ref != "" && st.Head != "":
		if _, err := git(ctx, dir, "symbolic-ref", "HEAD", st.Ref); err != nil {
			return err
		}
		if _, err := git(ctx, dir, "reset", "-q", "--hard", st.Head); err != nil {
			return err
		}
	case st.Head != "":
		if _, err := git(ctx, dir, "-c", "advice.detachedHead=false", "checkout", "-q", "--detach", st.Head); err != nil {
			return err
		}
	case st.Ref != "":
		if _, err := git(ctx, dir, "symbolic-ref", "HEAD", st.Ref); err != nil {
			return err
		}
	}
	if err := c.applyOverlay(ctx, st, dir, tmp); err != nil {
		return err
	}
	return verify(ctx, st, dir)
}

// inside returns the absolute path of rel within dir. The manifest comes from the server and must not write outside
// dir.
func inside(dir, rel string) (string, error) {
	abs := filepath.Join(dir, filepath.FromSlash(rel))
	if r, err := filepath.Rel(dir, abs); err != nil || r == ".." || strings.HasPrefix(r, "../") {
		return "", fmt.Errorf("overlay path %q escapes the working tree", rel)
	}
	return abs, nil
}

func (c *Client) applyOverlay(ctx context.Context, st *State, dir, tmp string) error {
	for _, e := range st.Overlay.Entries {
		abs, err := inside(dir, e.Path)
		if err != nil {
			return err
		}
		if e.Op == "delete" {
			if err := os.Remove(abs); err != nil && !errors.Is(err, os.ErrNotExist) {
				return err
			}
		}
		if e.Op == "symlink" {
			os.MkdirAll(filepath.Dir(abs), 0o755)
			os.Remove(abs)
			if err := os.Symlink(e.LinkTarget, abs); err != nil {
				return err
			}
		}
	}
	if len(st.Overlay.Objects) == 0 {
		return nil
	}
	want := map[string]OverlayEntry{}
	for _, e := range st.Overlay.Entries {
		if e.Op == "file" {
			want[e.Path] = e
		}
	}
	p := filepath.Join(tmp, "overlay.tar")
	if err := c.getObjects(ctx, st.Overlay.Objects, st.Overlay.SHA256, p); err != nil {
		return err
	}
	f, err := os.Open(p)
	if err != nil {
		return err
	}
	defer f.Close()
	tr := tar.NewReader(f)
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		e, ok := want[hdr.Name]
		if !ok {
			return fmt.Errorf("overlay contains %q, which is not in the manifest", hdr.Name)
		}
		abs, err := inside(dir, hdr.Name)
		if err != nil {
			return err
		}
		if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
			return err
		}
		os.Remove(abs)
		out, err := os.OpenFile(abs, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, os.FileMode(e.Mode))
		if err != nil {
			return err
		}
		h := sha256.New()
		_, err = io.Copy(io.MultiWriter(out, h), tr)
		out.Close()
		if err != nil {
			return err
		}
		if hex.EncodeToString(h.Sum(nil)) != e.SHA256 {
			return fmt.Errorf("overlay file %s failed verification", hdr.Name)
		}
		if err := os.Chmod(abs, os.FileMode(e.Mode)); err != nil {
			return err
		}
	}
}

func verify(ctx context.Context, st *State, dir string) error {
	if st.Head != "" {
		got, err := gitLine(ctx, dir, "rev-parse", "HEAD")
		if err != nil {
			return err
		}
		if got != st.Head {
			return fmt.Errorf("HEAD mismatch: want %s, got %s", st.Head, got)
		}
	}
	// After a restore new files are unstaged. Only files are compared here, so losing intent-to-add entries does not
	// affect the check.
	files, _, err := listFiles(ctx, dir, st.IncludeIgnored)
	if err != nil {
		return err
	}
	got, err := worktreeHash(dir, files)
	if err != nil {
		return err
	}
	if got != st.WorktreeSHA256 {
		return fmt.Errorf("working tree hash mismatch: want %s, got %s", st.WorktreeSHA256, got)
	}
	return nil
}

// RecordPath returns the file that records the branch id. It lives in the git directory, outside the working tree.
func RecordPath(ctx context.Context, dir string) (string, error) {
	p, err := gitLine(ctx, dir, "rev-parse", "--git-path", "mirabase-branch")
	if err != nil {
		return "", err
	}
	if !filepath.IsAbs(p) {
		p = filepath.Join(dir, p)
	}
	return p, nil
}

// Worktree restores the checkpoint to a base directory, then runs git worktree add to check out ref at dir.
func (c *Client) Worktree(ctx context.Context, checkpoint, dir, ref string) (string, error) {
	st, err := c.find(ctx, checkpoint)
	if err != nil {
		return "", err
	}
	abs, err := filepath.Abs(dir)
	if err != nil {
		return "", err
	}
	if ents, err := os.ReadDir(abs); err == nil && len(ents) > 0 {
		return "", fmt.Errorf("%s is not an empty directory", dir)
	}
	base := abs + ".base"
	if err := c.restoreState(ctx, st, base); err != nil {
		return "", err
	}
	os.Remove(abs)
	if _, err := git(ctx, base, "worktree", "add", "--force", abs, ref); err != nil {
		return "", err
	}
	return base, nil
}
