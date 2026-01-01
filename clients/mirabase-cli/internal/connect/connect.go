package connect

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

// Env is the machine connect works on. Tests replace it.
type Env struct {
	Home, GOOS, Cwd string
	Getenv          func(string) string
}

// Step statuses.
const (
	Written    = "written"
	Unchanged  = "unchanged"
	WouldWrite = "would-write"
	Manual     = "manual"
	Skipped    = "skipped"
	// Failed: this location could not be read or written; Note says why. Other locations were still handled.
	Failed = "failed"
)

// Step is one file or command of a host.
type Step struct {
	Host   string
	Status string
	// File is the file concerned, when there is one.
	File string
	// Target is where File leads when File is a symbolic link: the file that is changed.
	Target string
	// Note is what is left for the person to do, or why nothing was written.
	Note string
	// Snippet is, for Manual, the command to run or the entry to add.
	Snippet string
}

// Pending reports whether any step would change something once confirmed.
func Pending(steps []Step) bool {
	return slices.ContainsFunc(steps, func(s Step) bool { return s.Status == WouldWrite })
}

func (e Env) configHome() string {
	switch e.GOOS {
	case "darwin":
		return filepath.Join(e.Home, "Library", "Application Support")
	case "windows":
		if d := e.Getenv("APPDATA"); d != "" {
			return d
		}
		return filepath.Join(e.Home, "AppData", "Roaming")
	}
	return e.xdgConfig()
}

func (e Env) xdgConfig() string {
	if d := e.Getenv("XDG_CONFIG_HOME"); d != "" {
		return d
	}
	return filepath.Join(e.Home, ".config")
}

// userFiles are the user-level files of a host: the first is the one written when none exists yet.
func (e Env) userFiles(host string) []string {
	config := e.configHome()
	switch host {
	case "codex":
		home := e.Getenv("CODEX_HOME")
		if home == "" {
			home = filepath.Join(e.Home, ".codex")
		}
		return []string{filepath.Join(home, "config.toml")}
	case "cursor":
		return []string{filepath.Join(e.Home, ".cursor", "mcp.json")}
	case "windsurf":
		// Windsurf reads a build-specific file under ~/.codeium and, in current builds, a shared one under the config
		// home.
		shared := filepath.Join(e.xdgConfig(), "devin")
		if e.GOOS == "windows" {
			shared = filepath.Join(config, "devin")
		}
		return []string{filepath.Join(e.Home, ".codeium", "windsurf", "mcp_config.json"), filepath.Join(shared, "mcp_config.json")}
	case "vscode":
		return []string{filepath.Join(config, "Code", "User", "mcp.json")}
	case "claude-desktop":
		return []string{filepath.Join(config, "Claude", "claude_desktop_config.json")}
	}
	return nil
}

func exists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

// read returns a file's text and whether the file exists.
func read(file string) (string, bool, error) {
	b, err := os.ReadFile(file)
	if errors.Is(err, fs.ErrNotExist) {
		return "", false, nil
	}
	return string(b), err == nil, err
}

// write replaces file with text. The first time, an existing file is copied to <file>.mirabase-backup, which a later
// run does not replace: the backup stays the file as it was before connect touched it. An existing file keeps its
// mode; a new one is readable only by its owner. The text is written to a new file beside it and moved into place, so
// a host reading it never sees half a file. A file that is a symbolic link is changed where the link points, and the
// link stays.
func write(file, text string, existed bool) error {
	if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
		return err
	}
	mode := os.FileMode(0o600)
	if existed {
		real, err := filepath.EvalSymlinks(file)
		if err != nil {
			return err
		}
		file = real
		fi, err := os.Stat(file)
		if err != nil {
			return err
		}
		mode = fi.Mode().Perm()
		before, err := os.ReadFile(file)
		if err != nil {
			return err
		}
		if err := writeNew(file+".mirabase-backup", before, mode); err != nil && !errors.Is(err, fs.ErrExist) {
			return err
		}
	}
	// CreateTemp picks a random name and opens it with O_EXCL: a file or link someone left at the name is not followed.
	f, err := os.CreateTemp(filepath.Dir(file), filepath.Base(file)+".mirabase-*.tmp")
	if err != nil {
		return err
	}
	tmp := f.Name()
	err = f.Chmod(mode)
	if err == nil {
		_, err = f.WriteString(text)
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Rename(tmp, file)
	}
	if err != nil {
		os.Remove(tmp)
	}
	return err
}

// writeNew creates name with data, and fails with fs.ErrExist when something is already there.
func writeNew(name string, data []byte, mode os.FileMode) error {
	f, err := os.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		os.Remove(name)
	}
	return err
}

// resolvePath follows every symbolic link in p, for a file that may not exist yet: the part that exists is resolved
// and the rest is added back.
func resolvePath(p string) (string, error) {
	rest := ""
	for {
		real, err := filepath.EvalSymlinks(p)
		if err == nil {
			return filepath.Join(real, rest), nil
		}
		parent := filepath.Dir(p)
		if !errors.Is(err, fs.ErrNotExist) || parent == p {
			return "", err
		}
		rest, p = filepath.Join(filepath.Base(p), rest), parent
	}
}

// linkTarget is where file leads when it is a symbolic link, and "" when it is not one.
func linkTarget(file string) string {
	if fi, err := os.Lstat(file); err != nil || fi.Mode()&os.ModeSymlink == 0 {
		return ""
	}
	real, err := filepath.EvalSymlinks(file)
	if err != nil {
		return ""
	}
	return real
}

// outside reports where file really is when that is not under dir.
func outside(dir, file string) (string, bool) {
	root, err := resolvePath(dir)
	if err != nil {
		return file, true
	}
	real, err := resolvePath(file)
	if err != nil {
		return file, true
	}
	rel, err := filepath.Rel(root, real)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return real, true
	}
	return "", false
}

const notPlainJSON = "This file is not plain JSON (comments or a syntax error), or the place for the entry holds something else, so it was left as it is. Add the entry by hand."

const notSimpleTOML = "This file already defines a mirabase server in a form that cannot be edited safely as text, so it was left as it is. Set these two keys in it by hand."

// apply turns an edit into a step, writing the file unless this is a dry run.
func apply(host, file, next string, changed, ok, existed bool, snippet, note string, o Options) (Step, error) {
	target := linkTarget(file)
	if o.root != "" {
		// --project is a promise about this directory: a link that leads out of it is not followed.
		if real, out := outside(o.root, file); out {
			return Step{Host: host, Status: Manual, File: file, Target: target, Snippet: snippet,
				Note: fmt.Sprintf("This path leads to %s, outside this directory, so nothing was written. Add the entry there by hand, or remove the link.", real)}, nil
		}
	}
	switch {
	case !ok:
		return Step{Host: host, Status: Manual, File: file, Target: target, Snippet: snippet, Note: manualNote(file)}, nil
	case !changed:
		return Step{Host: host, Status: Unchanged, File: file, Target: target, Note: note}, nil
	case o.DryRun:
		return Step{Host: host, Status: WouldWrite, File: file, Target: target, Note: note}, nil
	}
	if err := write(file, next, existed); err != nil {
		return Step{}, fmt.Errorf("%s: %w", file, err)
	}
	return Step{Host: host, Status: Written, File: file, Target: target, Note: note}, nil
}

func manualNote(file string) string {
	if filepath.Ext(file) == ".toml" {
		return notSimpleTOML
	}
	return notPlainJSON
}

func indented(v json.RawMessage) string {
	var out bytes.Buffer
	if err := json.Indent(&out, v, "", "  "); err != nil {
		return string(v)
	}
	return out.String()
}

// jsonStep sets section.mirabase in a JSON config file. more makes further changes to the file and reports whether it
// changed anything; its ok is false when the file holds something it cannot change safely.
func jsonStep(host, file, section string, entry json.RawMessage, o Options, note string, more func(root *object) (changed, ok bool)) (Step, error) {
	text, existed, err := read(file)
	if err != nil {
		return Step{}, fmt.Errorf("%s: %w", file, err)
	}
	sectionOK := true
	next, changed, ok := editJSON(text, existed, func(root *object) bool {
		c, valid := setEntry(root, section, entry)
		if !valid {
			sectionOK = false
			return false
		}
		if more != nil {
			m, valid := more(root)
			if !valid {
				sectionOK = false
				return false
			}
			c = c || m
		}
		return c
	})
	snippet := indented(object{{section, object{{serverName, entry}}.raw()}}.raw())
	return apply(host, file, next, changed, ok && sectionOK, existed, snippet, note, o)
}

func vscodeStep(file string, r resolved, o Options) (Step, error) {
	return jsonStep("vscode", file, "servers", vscodeServer(r), o, "VS Code asks for the key the first time the server starts.", func(root *object) (bool, bool) {
		var inputs []json.RawMessage
		if raw, has := root.get("inputs"); has && json.Unmarshal(raw, &inputs) != nil {
			// Not a list: replacing it would lose what is there.
			return false, false
		}
		for _, in := range inputs {
			var item struct {
				ID string `json:"id"`
			}
			if json.Unmarshal(in, &item) == nil && item.ID == vscodeInputID {
				return false, true
			}
		}
		root.set("inputs", encode(append(inputs, vscodeInput())))
		return true, true
	})
}

const desktopNote = "Claude Desktop does not read your shell's environment, so this is the one host where the key sits in a file: open the file, replace the placeholder in AUTH_HEADER with \"Bearer <your key>\", keep the file readable only by you, then restart Claude Desktop."

func desktopStep(file string, r resolved, o Options) (Step, error) {
	// A key the person already put in is theirs: it is kept, and the rest of the entry is brought up to date.
	kept := ""
	if text, _, err := read(file); err == nil {
		var cfg struct {
			MCPServers map[string]struct {
				Env struct {
					AuthHeader string `json:"AUTH_HEADER"`
				} `json:"env"`
			} `json:"mcpServers"`
		}
		if json.Unmarshal([]byte(text), &cfg) == nil {
			if h := cfg.MCPServers[serverName].Env.AuthHeader; h != "" && h != desktopKeyHolder {
				kept = h
			}
		}
	}
	if kept != "" {
		return jsonStep("claude-desktop", file, "mcpServers", claudeDesktopServer(r, kept), o, "", nil)
	}
	return jsonStep("claude-desktop", file, "mcpServers", claudeDesktopServer(r, desktopKeyHolder), o, desktopNote, nil)
}

func codexStep(file string, r resolved, o Options, note string) (Step, error) {
	text, existed, err := read(file)
	if err != nil {
		return Step{}, fmt.Errorf("%s: %w", file, err)
	}
	table := codexTable(r)
	next, ok := editTOML(text, table)
	return apply("codex", file, next, next != text, ok, existed, table, note, o)
}

// claudeCodeUserStep is the command to run, and nothing more. Claude Code's user-level servers live in a state file
// the program rewrites itself, and its command stores the key in that file: so the command is left for the person to
// run, it is never run from here, and ~/.claude.json is neither read nor written.
func claudeCodeUserStep(r resolved) Step {
	return Step{
		Host: "claude-code", Status: Manual, Snippet: claudeCodeCommand(r),
		Note: "Run this once yourself: your shell fills in the key, and Claude Code then keeps it in its own file, ~/.claude.json. Or use --project to write .mcp.json here, which holds no key.",
	}
}

func (e Env) userSteps(r resolved, o Options) ([]Step, error) {
	files := e.userFiles(o.Host)
	one := func(s Step, err error) ([]Step, error) { return []Step{s}, err }
	switch o.Host {
	case "claude-code":
		return []Step{claudeCodeUserStep(r)}, nil
	case "codex":
		return one(codexStep(files[0], r, o, ""))
	case "cursor":
		return one(jsonStep(o.Host, files[0], "mcpServers", cursorServer(r), o, "", nil))
	case "windsurf":
		// Every location that exists is written; with none, the first.
		var present []string
		for _, f := range files {
			if exists(f) || exists(filepath.Dir(f)) {
				present = append(present, f)
			}
		}
		if len(present) == 0 {
			present = files[:1]
		}
		var steps []Step
		for _, f := range present {
			s, err := jsonStep(o.Host, f, "mcpServers", windsurfServer(r), o, "", nil)
			if err != nil {
				// The other location is still written and reported.
				s = Step{Host: o.Host, Status: Failed, File: f, Note: err.Error()}
			}
			steps = append(steps, s)
		}
		return steps, nil
	case "vscode":
		return one(vscodeStep(files[0], r, o))
	default:
		return one(desktopStep(files[0], r, o))
	}
}

func (e Env) projectSteps(r resolved, o Options) ([]Step, error) {
	one := func(s Step, err error) ([]Step, error) { return []Step{s}, err }
	switch o.Host {
	case "claude-code":
		return one(jsonStep(o.Host, filepath.Join(e.Cwd, ".mcp.json"), "mcpServers", claudeCodeProjectServer(r), o, "", nil))
	case "codex":
		return one(codexStep(filepath.Join(e.Cwd, ".codex", "config.toml"), r, o,
			"Codex reads a project's .codex/config.toml only in a project you have marked as trusted."))
	case "cursor":
		return one(jsonStep(o.Host, filepath.Join(e.Cwd, ".cursor", "mcp.json"), "mcpServers", cursorServer(r), o, "", nil))
	case "vscode":
		return one(vscodeStep(filepath.Join(e.Cwd, ".vscode", "mcp.json"), r, o))
	}
	return []Step{{Host: o.Host, Status: Skipped, Note: HostName(o.Host) + " has no project-level MCP file. Run connect without --project."}}, nil
}

// Connect plans the changes for one host and, unless o.DryRun, makes them. Options that make no sense are refused
// before anything is written.
func Connect(e Env, o Options) ([]Step, error) {
	if !slices.Contains(Hosts, o.Host) {
		return nil, fmt.Errorf("unknown host %q; the hosts are %s", o.Host, strings.Join(Hosts, ", "))
	}
	r, err := resolve(o)
	if err != nil {
		return nil, err
	}
	if o.Project {
		o.root = e.Cwd
		return e.projectSteps(r, o)
	}
	return e.userSteps(r, o)
}

// KeyEnv is the environment variable the entry names.
func KeyEnv(o Options) string {
	if o.KeyEnv == "" {
		return DefaultKeyEnv
	}
	return o.KeyEnv
}
