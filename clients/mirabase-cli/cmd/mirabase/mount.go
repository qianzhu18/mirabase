package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/exec"
	"syscall"
	"time"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/fusefs"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/journal"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/logx"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/syncer"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/workspace"
)

func newSyncer(w *workspace.Workspace, dir, sd string) *syncer.Syncer { return syncer.New(w, dir, sd) }

func workspaceHasPending(sd string) (int, error) {
	ops, err := journal.ReadPending(sd + "/journal")
	return len(ops), err
}

func unmount(dir string) error {
	for _, tool := range []string{"fusermount3", "fusermount"} {
		if p, err := exec.LookPath(tool); err == nil {
			out, err := exec.Command(p, "-u", "-z", dir).CombinedOutput()
			if err != nil {
				return fmt.Errorf("%s: %w: %s", tool, err, out)
			}
			return nil
		}
	}
	return syscall.Unmount(dir, 0)
}

// clearStaleMount handles a mount point left behind by a killed process: stat returns ENOTCONN.
func clearStaleMount(dir string) {
	if _, err := os.Stat(dir); errors.Is(err, syscall.ENOTCONN) {
		logx.Printf("cleaning up a stale mount point")
		if err := unmount(dir); err != nil {
			logx.Printf("cleanup failed: %v", err)
		}
	}
}

func cmdMount(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("mount", flag.ExitOnError)
	space := fs.String("space", envDefault("MIRABASE_SPACE"), "Space id, ext:<id> or default (env MIRABASE_SPACE)")
	branch := fs.String("branch", "", "branch id to mount; without it a new branch is created and remembered for <dir>")
	ro := fs.Bool("read-only", false, "mount read-only")
	setUsage(fs, "Usage: mirabase mount <dir> --space s [--branch b] [--read-only]\n\nMount a branch of the Space at <dir> with FUSE (Linux: fuse3; macOS: macFUSE or FUSE-T, not yet tested).\nUnmount with mirabase unmount <dir>. Without FUSE, use mirabase sync.")
	pos := parseFlags(fs, args)
	if len(pos) != 1 || *space == "" {
		return errors.New("usage: mirabase mount <dir> --space s [--branch b] [--read-only]")
	}
	c, err := api.FromEnv()
	if err != nil {
		return err
	}
	clearStaleMount(pos[0])
	if err := os.MkdirAll(pos[0], 0o755); err != nil {
		return err
	}
	m, sd, err := openState(ctx, wsOpts{dir: pos[0], space: *space, branch: *branch, mode: "mount", client: c})
	if err != nil {
		return err
	}
	w, err := workspace.Open(workspace.Config{
		API: c, Meta: m, StateDir: sd, ReadOnly: *ro, LocalIgnored: true, RevalidateTTL: revalidateTTL(),
	})
	if err != nil {
		return err
	}
	defer w.Close()
	noticeIgnored()
	if err := w.Start(ctx); err != nil {
		return err
	}
	srv, err := fusefs.Mount(m.Dir, w, *ro)
	if err != nil {
		return fmt.Errorf("mount failed (without /dev/fuse or CAP_SYS_ADMIN, use mirabase sync): %w", err)
	}
	logx.Printf("mounted %s (branch %s)", m.Dir, m.Branch)
	done := make(chan struct{})
	go func() {
		srv.Wait()
		close(done)
	}()
	select {
	case <-ctx.Done():
		for i := 0; i < 20; i++ {
			if err := srv.Unmount(); err == nil {
				break
			}
			time.Sleep(250 * time.Millisecond)
		}
		select {
		case <-done:
		case <-time.After(5 * time.Second):
		}
	case <-done:
	}
	if n := w.PendingCount(); n > 0 {
		logx.Printf("%d writes not yet uploaded; they stay in the local journal and resume at the next mount or drain", n)
	}
	return nil
}
