package main

import (
	"bufio"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"runtime"
	"strings"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/connect"
)

var connectUsage = "Usage: mirabase connect <host> [--project] [--tools lean|full] [--key-env NAME] [--dry-run] [--yes]\n\nHosts: " + strings.Join(connect.Hosts, ", ")

const connectHelp = `

Add this server's MCP endpoint (MIRABASE_API_URL, default ` + api.DefaultBaseURL + `) to an agent host, so the agent can
search, read and save in Mirabase. It edits the host's own config file, and only the mirabase entry in it; a file that
changes is first copied to <file>.mirabase-backup. No key is written by this command: the entry names the environment
variable, VS Code asks for the key once, and Claude Desktop gets a placeholder to replace by hand. For Claude Code it
prints Claude Code's own command, claude mcp add, for you to run (that command keeps the key in ~/.claude.json, so
it is never run from here); with --project it writes .mcp.json, which holds no key.

It shows the plan and asks before changing anything. Without a terminal nothing changes unless --yes is given.
Running it again changes nothing. Examples:
  mirabase connect cursor
  mirabase connect claude-code --project
  mirabase connect codex --tools full --dry-run`

var stepLabels = map[string]string{
	connect.Written: "updated", connect.Unchanged: "already set", connect.WouldWrite: "will update",
	connect.Manual: "manual step", connect.Skipped: "skipped",
	connect.Failed: "failed",
}

func describeStep(w io.Writer, s connect.Step) {
	line := "  " + connect.HostName(s.Host) + ": " + stepLabels[s.Status]
	if s.File != "" {
		line += "  " + s.File
	}
	if s.Target != "" {
		line += " -> " + s.Target
	}
	fmt.Fprintln(w, line)
	if s.Note != "" {
		fmt.Fprintln(w, "    "+s.Note)
	}
	if s.Snippet != "" {
		for _, l := range strings.Split(strings.TrimRight(s.Snippet, "\n"), "\n") {
			fmt.Fprintln(w, "      "+l)
		}
	}
}

func isTerminal(f *os.File) bool {
	fi, err := f.Stat()
	return err == nil && fi.Mode()&os.ModeCharDevice != 0
}

// connectIO is what runConnect needs from the terminal. Tests replace it.
type connectIO struct {
	out      io.Writer
	in       io.Reader
	terminal bool
}

func runConnect(e connect.Env, o connect.Options, yes bool, tio connectIO) (int, error) {
	dry := o.DryRun
	o.DryRun = true
	plan, err := connect.Connect(e, o)
	if err != nil {
		return 2, err
	}
	fmt.Fprintln(tio.out, "Plan:")
	for _, s := range plan {
		describeStep(tio.out, s)
	}
	failed := func(steps []connect.Step) (int, error) {
		for _, s := range steps {
			if s.Status == connect.Failed {
				return 1, fmt.Errorf("%s: one location could not be read or written; the others were handled as shown", connect.HostName(o.Host))
			}
		}
		return 0, nil
	}
	if !connect.Pending(plan) || dry {
		return failed(plan)
	}
	if !yes {
		if !tio.terminal {
			fmt.Fprintln(tio.out, "\nNothing was changed. Run again with --yes to make these changes.")
			return 0, nil
		}
		fmt.Fprint(tio.out, "\nMake these changes? [y/N] ")
		answer, _ := bufio.NewReader(tio.in).ReadString('\n')
		if a := strings.ToLower(strings.TrimSpace(answer)); a != "y" && a != "yes" {
			fmt.Fprintln(tio.out, "Nothing was changed.")
			return 0, nil
		}
	}
	o.DryRun = false
	done, err := connect.Connect(e, o)
	if err != nil {
		return 1, err
	}
	fmt.Fprintln(tio.out, "\nDone:")
	for _, s := range done {
		describeStep(tio.out, s)
	}
	if code, err := failed(done); err != nil {
		return code, err
	}
	name, keyEnv := connect.HostName(o.Host), connect.KeyEnv(o)
	switch {
	case o.Host == "vscode" || o.Host == "claude-desktop":
		// Neither reads the key from the environment; the note above says where it goes.
		fmt.Fprintf(tio.out, "\nRestart %s so it reads the new configuration.\n", name)
	case e.Getenv(keyEnv) == "":
		fmt.Fprintf(tio.out, "\n%s is not set in this shell. Set %s in the environment %s starts in, then restart %s.\n", keyEnv, keyEnv, name, name)
	default:
		fmt.Fprintf(tio.out, "\nRestart %s, from a shell where %s is set, so it reads the new configuration.\n", name, keyEnv)
	}
	return 0, nil
}

func cmdConnect(args []string) (int, error) {
	fs := flag.NewFlagSet("connect", flag.ExitOnError)
	o := connect.Options{}
	fs.BoolVar(&o.Project, "project", false, "write the project file in this directory (.mcp.json, .codex/config.toml, .cursor/mcp.json, .vscode/mcp.json) instead of the user-level one")
	fs.StringVar(&o.Tools, "tools", "lean", "lean: /mcp/lean, a short tool list for memory and files; full: /mcp, every tool")
	fs.StringVar(&o.KeyEnv, "key-env", connect.DefaultKeyEnv, "name of the environment variable that holds the agent's key")
	fs.BoolVar(&o.DryRun, "dry-run", false, "show the plan and change nothing")
	yes := fs.Bool("yes", false, "make the changes without asking")
	setUsage(fs, connectUsage+connectHelp)
	pos := parseFlags(fs, args)
	if len(pos) != 1 {
		return 2, errors.New(connectUsage)
	}
	o.Host = pos[0]
	o.APIURL = os.Getenv("MIRABASE_API_URL")
	if o.APIURL == "" {
		o.APIURL = api.DefaultBaseURL
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return 1, err
	}
	cwd, err := os.Getwd()
	if err != nil {
		return 1, err
	}
	e := connect.Env{Home: home, GOOS: runtime.GOOS, Cwd: cwd, Getenv: os.Getenv}
	return runConnect(e, o, *yes, connectIO{out: os.Stdout, in: os.Stdin, terminal: isTerminal(os.Stdin) && isTerminal(os.Stdout)})
}
