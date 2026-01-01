package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/gitws"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/logx"
)

func printJSON(v any) {
	b, _ := json.MarshalIndent(v, "", "  ")
	fmt.Println(string(b))
}

func randKey(prefix string) string {
	b := make([]byte, 8)
	rand.Read(b)
	return prefix + hex.EncodeToString(b)
}

const branchUsage = `Usage:
  mirabase branch create <name> --space s [--from b] [--checkpoint c] [--ttl-days n]
  mirabase branch list --space s
  mirabase branch get <b> --space s
  mirabase branch rename <b> <name> --space s
  mirabase branch extend <b> --ttl-days n --space s
  mirabase branch diff <b> [--path p] --space s
  mirabase branch checkpoint <b> [--name n] --space s
  mirabase branch checkpoints <b> --space s
  mirabase branch rollback <b> <checkpoint> --space s
  mirabase branch merge <b> --message m [--paths p]... [--on-conflict abort|keep_main|keep_branch] --space s
  mirabase branch abandon <b> --space s`

type listFlag []string

func (l *listFlag) String() string     { return strings.Join(*l, ",") }
func (l *listFlag) Set(s string) error { *l = append(*l, s); return nil }

func cmdBranch(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return errors.New(branchUsage)
	}
	if isHelp(args) {
		fmt.Println(branchUsage)
		return nil
	}
	sub := args[0]
	fs := flag.NewFlagSet("branch "+sub, flag.ExitOnError)
	space := fs.String("space", envDefault("MIRABASE_SPACE"), "Space id, ext:<id> or default (env MIRABASE_SPACE)")
	from := fs.String("from", "", "create: branch to start from (default main)")
	checkpoint := fs.String("checkpoint", "", "create: checkpoint to start from")
	ttl := fs.Int("ttl-days", 0, "create, extend: days until the branch expires")
	path := fs.String("path", "", "diff: only this path")
	name := fs.String("name", "", "checkpoint: checkpoint name (default cp-<UTC time>)")
	message := fs.String("message", "", "merge: merge message (required)")
	onConflict := fs.String("on-conflict", "abort", "merge: abort, keep_main or keep_branch")
	var paths listFlag
	fs.Var(&paths, "paths", "merge: merge only this path (repeatable)")
	setUsage(fs, branchUsage)
	pos := parseFlags(fs, args[1:])
	if *space == "" {
		return errors.New("--space is required")
	}
	c, err := api.FromEnv()
	if err != nil {
		return err
	}
	need := func(n int) error {
		if len(pos) < n {
			return errors.New(branchUsage)
		}
		return nil
	}
	switch sub {
	case "create":
		if err := need(1); err != nil {
			return err
		}
		b, err := c.CreateBranch(ctx, *space, api.CreateBranchRequest{
			Name: pos[0], From: *from, CheckpointID: *checkpoint, TTLDays: int64(*ttl),
		}, randKey("mb-branch-"))
		if err != nil {
			return err
		}
		printJSON(b)
	case "list":
		l, err := c.ListBranches(ctx, *space)
		if err != nil {
			return err
		}
		printJSON(l)
	case "get":
		if err := need(1); err != nil {
			return err
		}
		b, err := c.GetBranch(ctx, *space, pos[0])
		if err != nil {
			return err
		}
		printJSON(b)
	case "rename":
		if err := need(2); err != nil {
			return err
		}
		b, err := c.PatchBranch(ctx, *space, pos[0], api.PatchBranchRequest{Name: pos[1]})
		if err != nil {
			return err
		}
		printJSON(b)
	case "extend":
		if err := need(1); err != nil {
			return err
		}
		if *ttl <= 0 {
			return errors.New("--ttl-days is required: the number of days from now until the branch expires")
		}
		b, err := c.PatchBranch(ctx, *space, pos[0], api.PatchBranchRequest{TTLDays: int64(*ttl)})
		if err != nil {
			return err
		}
		printJSON(b)
	case "diff":
		if err := need(1); err != nil {
			return err
		}
		l, err := c.Diff(ctx, *space, pos[0], *path)
		if err != nil {
			return err
		}
		for _, d := range l {
			fmt.Printf("%s %s\n", d.Change, d.Path)
			if d.UnifiedDiff != "" {
				fmt.Println(d.UnifiedDiff)
			}
		}
	case "checkpoint":
		if err := need(1); err != nil {
			return err
		}
		n := *name
		if n == "" {
			n = time.Now().UTC().Format("cp-20060102T150405Z")
		}
		cp, err := c.CreateCheckpoint(ctx, *space, pos[0], n, nil, randKey("mb-cp-"))
		if err != nil {
			return err
		}
		printJSON(cp)
	case "checkpoints":
		if err := need(1); err != nil {
			return err
		}
		l, err := c.ListCheckpoints(ctx, *space, pos[0])
		if err != nil {
			return err
		}
		for i := range l {
			l[i].Git = nil
		}
		printJSON(l)
	case "rollback":
		if err := need(2); err != nil {
			return err
		}
		b, err := c.Rollback(ctx, *space, pos[0], pos[1], randKey("mb-rollback-"))
		if err != nil {
			return err
		}
		printJSON(b)
	case "merge":
		if err := need(1); err != nil {
			return err
		}
		if *message == "" {
			return errors.New("--message is required")
		}
		r, err := c.Merge(ctx, *space, pos[0], api.MergeRequest{
			Message: *message, Paths: paths, OnConflict: *onConflict,
		}, randKey("mb-merge-"))
		if err != nil {
			var e *api.Error
			if errors.As(err, &e) && len(e.Raw) > 0 {
				fmt.Fprintln(os.Stderr, logx.Redact(string(e.Raw)))
			}
			return err
		}
		printJSON(r)
	case "abandon":
		if err := need(1); err != nil {
			return err
		}
		return c.AbandonBranch(ctx, *space, pos[0])
	default:
		return errors.New(branchUsage)
	}
	return nil
}

const gitUsage = `Usage:
  mirabase git save [--branch b] [--name n] [--include-ignored] [--dir repo] --space s
  mirabase git restore <checkpoint> <dir> [--branch b] --space s
  mirabase git worktree <checkpoint> <dir> --ref r [--branch b] --space s

Without --branch, save creates a branch and records it in .git/mirabase-branch; later saves extend an incremental chain.
Without --branch, restore and worktree look the checkpoint id up in the Space.
worktree restores the repository to <dir>.base, then runs git worktree add to check out r at <dir>.
The index is not saved separately: after a restore every change is unstaged. Files ignored by .gitignore and .env
files are not saved by default.`

func cmdGit(ctx context.Context, args []string) error {
	if len(args) == 0 {
		return errors.New(gitUsage)
	}
	if isHelp(args) {
		fmt.Println(gitUsage)
		return nil
	}
	sub := args[0]
	fs := flag.NewFlagSet("git "+sub, flag.ExitOnError)
	setUsage(fs, gitUsage)
	space := fs.String("space", envDefault("MIRABASE_SPACE"), "Space")
	branch := fs.String("branch", envDefault("MIRABASE_BRANCH"), "branch")
	name := fs.String("name", "", "checkpoint name")
	include := fs.Bool("include-ignored", false, "also save files ignored by .gitignore")
	ref := fs.String("ref", "", "ref to check out in the worktree")
	dir := fs.String("dir", ".", "repository directory")
	pos := parseFlags(fs, args[1:])
	if *space == "" {
		return errors.New("--space is required")
	}
	c, err := api.FromEnv()
	if err != nil {
		return err
	}
	g := &gitws.Client{API: c, Space: *space, Branch: *branch}
	switch sub {
	case "save":
		rec, err := gitws.RecordPath(ctx, *dir)
		if err != nil {
			return err
		}
		if g.Branch == "" {
			if b, err := os.ReadFile(rec); err == nil {
				g.Branch = strings.TrimSpace(string(b))
			}
		}
		if g.Branch == "" {
			b, err := c.CreateBranch(ctx, *space, api.CreateBranchRequest{
				Name: "git-" + time.Now().UTC().Format("20060102-150405"),
			}, randKey("mb-branch-"))
			if err != nil {
				return err
			}
			g.Branch = b.ID
			logx.Printf("created branch %s (%s)", b.Name, b.ID)
		}
		cp, st, err := g.Save(ctx, *dir, gitws.SaveOptions{Name: *name, IncludeIgnored: *include})
		if err != nil {
			return err
		}
		os.WriteFile(rec, []byte(g.Branch+"\n"), 0o600)
		fmt.Printf("%s\n", cp.ID)
		logx.Printf("saved checkpoint %s: branch %s, HEAD %s, %d bundles in the chain, %d overlay entries",
			cp.ID, g.Branch, st.Head, len(st.Bundles), len(st.Overlay.Entries))
	case "restore":
		if len(pos) != 2 {
			return errors.New(gitUsage)
		}
		st, err := g.Restore(ctx, pos[0], pos[1])
		if err != nil {
			return err
		}
		logx.Printf("restored to %s, HEAD %s, verified", pos[1], st.Head)
	case "worktree":
		if len(pos) != 2 || *ref == "" {
			return errors.New(gitUsage)
		}
		base, err := g.Worktree(ctx, pos[0], pos[1], *ref)
		if err != nil {
			return err
		}
		logx.Printf("restored to %s; %s checked out at %s", base, *ref, pos[1])
	default:
		return errors.New(gitUsage)
	}
	return nil
}
