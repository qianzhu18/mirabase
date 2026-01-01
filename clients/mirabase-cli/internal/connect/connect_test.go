package connect

import (
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

const sentinelKey = "mb_test_SENTINEL_KEY_VALUE"

type rig struct {
	t   *testing.T
	env Env
}

func setup(t *testing.T) *rig {
	t.Helper()
	r := &rig{t: t}
	vars := map[string]string{DefaultKeyEnv: sentinelKey}
	r.env = Env{
		Home: filepath.Join(t.TempDir(), "home"), GOOS: "linux", Cwd: filepath.Join(t.TempDir(), "project"),
		Getenv: func(k string) string { return vars[k] },
	}
	os.MkdirAll(r.env.Home, 0o755)
	os.MkdirAll(r.env.Cwd, 0o755)
	return r
}

func (r *rig) connect(o Options) []Step {
	r.t.Helper()
	if o.APIURL == "" {
		o.APIURL = "https://api.mirabase.io"
	}
	steps, err := Connect(r.env, o)
	if err != nil {
		r.t.Fatal(err)
	}
	return steps
}

func (r *rig) one(o Options) Step {
	r.t.Helper()
	steps := r.connect(o)
	if len(steps) != 1 {
		r.t.Fatalf("steps: %+v", steps)
	}
	return steps[0]
}

func readFile(t *testing.T, p string) string {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func parsed(t *testing.T, text string) any {
	t.Helper()
	var v any
	if err := json.Unmarshal([]byte(text), &v); err != nil {
		t.Fatalf("%v in %s", err, text)
	}
	return v
}

// The key's value reaches no file, whatever host is connected.
func (r *rig) assertNoKeyOnDisk() {
	r.t.Helper()
	for _, root := range []string{r.env.Home, r.env.Cwd} {
		filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
			if err == nil && !d.IsDir() && strings.Contains(readFile(r.t, p), sentinelKey) {
				r.t.Errorf("%s contains the key", p)
			}
			return nil
		})
	}
}

// The shapes written here are the ones integrations/mcp generates into hosts/: a change there must be made here too.
func TestShapesMatchTheTypeScriptInstaller(t *testing.T) {
	hosts := "../../../../integrations/mcp/hosts"
	if _, err := os.Stat(hosts); err != nil {
		t.Skip("integrations/mcp/hosts not found: the test runs outside the repository")
	}
	r, err := resolve(Options{APIURL: "https://api.mirabase.io"})
	if err != nil {
		t.Fatal(err)
	}
	wrap := func(section string, entry json.RawMessage) string {
		return string(object{{section, object{{serverName, entry}}.raw()}}.raw())
	}
	vscode := object{{"inputs", encode([]json.RawMessage{vscodeInput()})}, {"servers", object{{serverName, vscodeServer(r)}}.raw()}}
	for file, got := range map[string]string{
		"claude-code/.mcp.json":                     wrap("mcpServers", claudeCodeProjectServer(r)),
		"cursor/mcp.json":                           wrap("mcpServers", cursorServer(r)),
		"windsurf/mcp_config.json":                  wrap("mcpServers", windsurfServer(r)),
		"claude-desktop/claude_desktop_config.json": wrap("mcpServers", claudeDesktopServer(r, desktopKeyHolder)),
		"vscode/mcp.json":                           string(vscode.raw()),
	} {
		if want := readFile(t, filepath.Join(hosts, file)); !reflect.DeepEqual(parsed(t, got), parsed(t, want)) {
			t.Errorf("%s differs:\n%s\nwant\n%s", file, got, want)
		}
	}
	if got, want := codexTable(r), readFile(t, filepath.Join(hosts, "codex/config.toml")); got != want {
		t.Errorf("codex table:\n%s\nwant\n%s", got, want)
	}
	// add.sh adds for the current project; connect adds for the user, as the installer's own step does.
	want := strings.TrimSpace(strings.TrimPrefix(readFile(t, filepath.Join(hosts, "claude-code/add.sh")), "#!/bin/sh"))
	if got := strings.Replace(claudeCodeCommand(r), " --scope user", "", 1); got != want {
		t.Errorf("claude command:\n%s\nwant\n%s", got, want)
	}
}

func TestCursorKeepsEverythingElseAndIsIdempotent(t *testing.T) {
	r := setup(t)
	file := filepath.Join(r.env.Home, ".cursor", "mcp.json")
	os.MkdirAll(filepath.Dir(file), 0o755)
	before := "{\n    \"zeta\": {\"keep\": [1, 2]},\n    \"mcpServers\": {\n        \"other\": {\"url\": \"https://other.example\"}\n    },\n    \"alpha\": true\n}\n"
	os.WriteFile(file, []byte(before), 0o640)

	if s := r.one(Options{Host: "cursor", DryRun: true}); s.Status != WouldWrite || readFile(t, file) != before {
		t.Fatalf("dry run: %+v", s)
	}
	if s := r.one(Options{Host: "cursor"}); s.Status != Written || s.File != file {
		t.Fatalf("%+v", s)
	}
	after := readFile(t, file)
	want := "{\n    \"zeta\": {\n        \"keep\": [\n            1,\n            2\n        ]\n    },\n    \"mcpServers\": {\n        \"other\": {\n            \"url\": \"https://other.example\"\n        },\n        \"mirabase\": {\n            \"url\": \"https://api.mirabase.io/mcp/lean\",\n            \"headers\": {\n                \"Authorization\": \"Bearer ${env:MIRABASE_API_KEY}\"\n            }\n        }\n    },\n    \"alpha\": true\n}\n"
	if after != want {
		t.Fatalf("file:\n%s", after)
	}
	if readFile(t, file+".mirabase-backup") != before {
		t.Fatal("the backup is not the file as it was")
	}
	if fi, _ := os.Stat(file); fi.Mode().Perm() != 0o640 {
		t.Fatalf("mode changed to %v", fi.Mode().Perm())
	}
	os.Remove(file + ".mirabase-backup")
	if s := r.one(Options{Host: "cursor"}); s.Status != Unchanged || readFile(t, file) != after {
		t.Fatalf("second run: %+v", s)
	}
	if _, err := os.Stat(file + ".mirabase-backup"); err == nil {
		t.Fatal("an unchanged file was backed up again")
	}
	// Another endpoint replaces the entry and nothing else.
	if s := r.one(Options{Host: "cursor", Tools: "full", KeyEnv: "AGENT_KEY"}); s.Status != Written {
		t.Fatalf("%+v", s)
	}
	if got := readFile(t, file); !strings.Contains(got, `"https://api.mirabase.io/mcp"`) || !strings.Contains(got, "${env:AGENT_KEY}") || !strings.Contains(got, "other.example") {
		t.Fatal(got)
	}
	r.assertNoKeyOnDisk()
}

func TestNewFilesAndProjectFiles(t *testing.T) {
	r := setup(t)
	for host, rel := range map[string]string{"claude-code": ".mcp.json", "cursor": ".cursor/mcp.json", "vscode": ".vscode/mcp.json", "codex": ".codex/config.toml"} {
		s := r.one(Options{Host: host, Project: true})
		if s.Status != Written || s.File != filepath.Join(r.env.Cwd, rel) {
			t.Fatalf("%s: %+v", host, s)
		}
		if fi, _ := os.Stat(s.File); fi.Mode().Perm() != 0o600 {
			t.Fatalf("%s: a new file has mode %v", host, fi.Mode().Perm())
		}
		if s = r.one(Options{Host: host, Project: true}); s.Status != Unchanged {
			t.Fatalf("%s second run: %+v", host, s)
		}
	}
	if got := readFile(t, filepath.Join(r.env.Cwd, ".mcp.json")); !strings.Contains(got, `"Bearer ${MIRABASE_API_KEY}"`) || !strings.Contains(got, `"type": "http"`) {
		t.Fatal(got)
	}
	for _, host := range []string{"windsurf", "claude-desktop"} {
		if s := r.one(Options{Host: host, Project: true}); s.Status != Skipped || s.Note == "" {
			t.Fatalf("%s: %+v", host, s)
		}
	}
	r.assertNoKeyOnDisk()
}

func TestFileThatIsNotPlainJSONIsLeftAlone(t *testing.T) {
	r := setup(t)
	file := filepath.Join(r.env.Home, ".cursor", "mcp.json")
	os.MkdirAll(filepath.Dir(file), 0o755)
	for _, text := range []string{"{\n  // my servers\n  \"mcpServers\": {}\n}\n", "[1]", "{\"mcpServers\": 3}", "{} trailing"} {
		os.WriteFile(file, []byte(text), 0o644)
		s := r.one(Options{Host: "cursor"})
		if s.Status != Manual || !strings.Contains(s.Snippet, `"mirabase"`) || readFile(t, file) != text {
			t.Fatalf("%q: %+v", text, s)
		}
	}
}

const codexWant = "url = \"https://api.mirabase.io/mcp/lean\"\nbearer_token_env_var = \"MIRABASE_API_KEY\"\n"

func TestCodexTable(t *testing.T) {
	r := setup(t)
	file := filepath.Join(r.env.Home, ".codex", "config.toml")
	os.MkdirAll(filepath.Dir(file), 0o755)
	// One plain table with simple lines: its two keys are set where they stand, and every other line stays.
	os.WriteFile(file, []byte("# mine\nmodel = \"x\"\nnotes = \"\"\"\n[mcp_servers.mirabase]\nnot a table\n\"\"\"\n\n[mcp_servers.mirabase]\n# my comment\nurl = \"https://old.example/mcp\" # old\nstartup_timeout_sec = 20\n\n[mcp_servers.other]\nurl = \"https://mirabase.example\"\n"), 0o644)
	if s := r.one(Options{Host: "codex"}); s.Status != Written {
		t.Fatalf("%+v", s)
	}
	want := "# mine\nmodel = \"x\"\nnotes = \"\"\"\n[mcp_servers.mirabase]\nnot a table\n\"\"\"\n\n[mcp_servers.mirabase]\n# my comment\nurl = \"https://api.mirabase.io/mcp/lean\"\nstartup_timeout_sec = 20\nbearer_token_env_var = \"MIRABASE_API_KEY\"\n\n[mcp_servers.other]\nurl = \"https://mirabase.example\"\n"
	if got := readFile(t, file); got != want {
		t.Fatalf("file:\n%s", got)
	}
	if s := r.one(Options{Host: "codex"}); s.Status != Unchanged {
		t.Fatalf("second run: %+v", s)
	}
	// No mention of a mirabase server (another server with a longer name is not one): the table is added at the end.
	for _, before := range []string{"model = \"x\"\n", "[mcp_servers.mirabase-staging]\nurl = \"https://s.example\"\n", "[mcp_servers]\nother = { url = \"https://mirabase.example\" }\n"} {
		os.WriteFile(file, []byte(before), 0o644)
		r.one(Options{Host: "codex"})
		if got := readFile(t, file); got != before+"\n[mcp_servers.mirabase]\n"+codexWant {
			t.Fatalf("appended:\n%s", got)
		}
		if s := r.one(Options{Host: "codex"}); s.Status != Unchanged {
			t.Fatalf("second run after %q: %+v", before, s)
		}
	}
	r.assertNoKeyOnDisk()
}

// Any other way the file can already define the server is left alone: appending a second table would make a
// duplicate key, which breaks the file, and cutting a table this code cannot parse would lose lines.
func TestCodexFileItCannotEditSafelyIsLeftAlone(t *testing.T) {
	r := setup(t)
	file := filepath.Join(r.env.Home, ".codex", "config.toml")
	os.MkdirAll(filepath.Dir(file), 0o755)
	for name, text := range map[string]string{
		"comment on the header":   "[mcp_servers.mirabase] # mine\nurl = \"x\"\n",
		"quoted key":              "[mcp_servers.\"mirabase\"]\nurl = \"x\"\n",
		"literal quoted key":      "[mcp_servers.'mirabase']\nurl = \"x\"\n",
		"spaces in the header":    "[ mcp_servers . mirabase ]\nurl = \"x\"\n",
		"inline table":            "[mcp_servers]\nmirabase = { url = \"x\" }\n",
		"dotted key in the table": "[mcp_servers]\nmirabase.url = \"x\"\n",
		"dotted key at the root":  "mcp_servers.mirabase.url = \"x\"\n",
		"inline table at root":    "mcp_servers = { mirabase = { url = \"x\" } }\n",
		"multi-line array":        "[mcp_servers.mirabase]\nurl = \"x\"\nargs = [\n  [\"a\"],\n]\n",
		"multi-line string":       "[mcp_servers.mirabase]\nurl = \"\"\"\nx\"\"\"\n",
		"inline table value":      "[mcp_servers.mirabase]\nenv = { A = \"b\" }\n",
		"sub-table":               "[mcp_servers.mirabase]\nurl = \"x\"\n\n[mcp_servers.mirabase.env]\nA = \"b\"\n",
		"sub-table alone":         "[mcp_servers.mirabase.env]\nA = \"b\"\n",
		"two tables":              "[mcp_servers.mirabase]\nurl = \"x\"\n\n[mcp_servers.mirabase]\nurl = \"y\"\n",
		"array of tables":         "[[mcp_servers.mirabase]]\nurl = \"x\"\n",
	} {
		os.WriteFile(file, []byte(text), 0o644)
		for _, dry := range []bool{true, false} {
			s := r.one(Options{Host: "codex", DryRun: dry})
			if s.Status != Manual || !strings.Contains(s.Snippet, "[mcp_servers.mirabase]\n"+codexWant) || !strings.Contains(s.Note, "by hand") || readFile(t, file) != text {
				t.Errorf("%s (dry=%v): %+v\n%s", name, dry, s, readFile(t, file))
			}
		}
		if _, err := os.Stat(file + ".mirabase-backup"); err == nil {
			t.Fatalf("%s: a backup was written for a file that was not changed", name)
		}
	}
}

// The backup is the file as it was before connect first changed it: a later change does not replace it. No
// temporary file is left behind.
func TestBackupIsWrittenOnce(t *testing.T) {
	r := setup(t)
	file := filepath.Join(r.env.Home, ".cursor", "mcp.json")
	os.MkdirAll(filepath.Dir(file), 0o755)
	os.WriteFile(file, []byte("{\"original\": true}\n"), 0o644)
	r.one(Options{Host: "cursor"})
	if s := r.one(Options{Host: "cursor", Tools: "full"}); s.Status != Written {
		t.Fatalf("%+v", s)
	}
	if got := readFile(t, file+".mirabase-backup"); got != "{\"original\": true}\n" {
		t.Fatalf("backup: %s", got)
	}
	ents, _ := os.ReadDir(filepath.Dir(file))
	if len(ents) != 2 {
		t.Fatalf("files left: %v", ents)
	}
}

// A write that fails leaves no temporary file and the config as it was.
func TestFailedWriteLeavesNoTemporaryFile(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root ignores directory permissions")
	}
	r := setup(t)
	dir := filepath.Join(r.env.Home, ".cursor")
	os.MkdirAll(dir, 0o755)
	os.Chmod(dir, 0o555)
	defer os.Chmod(dir, 0o755)
	if _, err := Connect(r.env, Options{Host: "cursor", APIURL: "https://api.mirabase.io"}); err == nil {
		t.Fatal("a write into a read-only directory succeeded")
	}
	if ents, _ := os.ReadDir(dir); len(ents) != 0 {
		t.Fatalf("files left: %v", ents)
	}
}

// --project never writes outside the current directory, whatever a link in it points at.
func TestProjectRefusesALinkOutOfTheDirectory(t *testing.T) {
	r := setup(t)
	outside := filepath.Join(r.env.Home, "elsewhere.json")
	os.WriteFile(outside, []byte("{}\n"), 0o644)
	link := filepath.Join(r.env.Cwd, ".mcp.json")
	if err := os.Symlink(outside, link); err != nil {
		t.Skip(err)
	}
	for _, dry := range []bool{true, false} {
		s := r.one(Options{Host: "claude-code", Project: true, DryRun: dry})
		if s.Status != Manual || !strings.Contains(s.Note, "outside") || !strings.Contains(s.Snippet, `"mirabase"`) || readFile(t, outside) != "{}\n" {
			t.Fatalf("dry=%v: %+v", dry, s)
		}
	}
	// A linked parent directory is the same thing.
	os.MkdirAll(filepath.Join(r.env.Home, "shared-cursor"), 0o755)
	os.Symlink(filepath.Join(r.env.Home, "shared-cursor"), filepath.Join(r.env.Cwd, ".cursor"))
	if s := r.one(Options{Host: "cursor", Project: true}); s.Status != Manual {
		t.Fatalf("%+v", s)
	}
	if ents, _ := os.ReadDir(filepath.Join(r.env.Home, "shared-cursor")); len(ents) != 0 {
		t.Fatalf("written through the linked directory: %v", ents)
	}
	// A link that stays inside the directory is followed, and the plan names where it leads.
	os.Remove(link)
	inside := filepath.Join(r.env.Cwd, "config", "mcp.json")
	os.MkdirAll(filepath.Dir(inside), 0o755)
	os.WriteFile(inside, []byte("{}\n"), 0o644)
	os.Symlink(inside, link)
	s := r.one(Options{Host: "claude-code", Project: true, DryRun: true})
	if s.Status != WouldWrite || filepath.Base(s.Target) != "mcp.json" || filepath.Base(filepath.Dir(s.Target)) != "config" {
		t.Fatalf("%+v", s)
	}
	if s = r.one(Options{Host: "claude-code", Project: true}); s.Status != Written || !strings.Contains(readFile(t, inside), `"mirabase"`) {
		t.Fatalf("%+v", s)
	}
}

func TestVSCodeInputsThatAreNotAListAreLeftAlone(t *testing.T) {
	r := setup(t)
	file := filepath.Join(r.env.Home, ".config", "Code", "User", "mcp.json")
	os.MkdirAll(filepath.Dir(file), 0o755)
	const text = "{\n  \"inputs\": {\"mine\": 1},\n  \"servers\": {}\n}\n"
	os.WriteFile(file, []byte(text), 0o644)
	s := r.one(Options{Host: "vscode"})
	if s.Status != Manual || !strings.Contains(s.Snippet, `"servers"`) || readFile(t, file) != text {
		t.Fatalf("%+v\n%s", s, readFile(t, file))
	}
}

// One Windsurf location failing does not hide that the other was written.
func TestWindsurfReportsEachLocation(t *testing.T) {
	r := setup(t)
	a := filepath.Join(r.env.Home, ".codeium", "windsurf", "mcp_config.json")
	b := filepath.Join(r.env.Home, ".config", "devin", "mcp_config.json")
	os.MkdirAll(filepath.Dir(a), 0o755)
	os.MkdirAll(b, 0o755) // a directory where the file should be: it cannot be read or written
	steps := r.connect(Options{Host: "windsurf"})
	if len(steps) != 2 || steps[0].Status != Written || steps[0].File != a || steps[1].Status != Failed || steps[1].File != b || steps[1].Note == "" {
		t.Fatalf("%+v", steps)
	}
}

func TestVSCodeAddsItsInputOnce(t *testing.T) {
	r := setup(t)
	file := filepath.Join(r.env.Home, ".config", "Code", "User", "mcp.json")
	os.MkdirAll(filepath.Dir(file), 0o755)
	os.WriteFile(file, []byte("{\n  \"inputs\": [{\"id\": \"theirs\", \"type\": \"promptString\"}],\n  \"servers\": {}\n}\n"), 0o644)
	if s := r.one(Options{Host: "vscode"}); s.Status != Written || s.Note == "" {
		t.Fatalf("%+v", s)
	}
	var cfg struct {
		Inputs  []map[string]any          `json:"inputs"`
		Servers map[string]map[string]any `json:"servers"`
	}
	json.Unmarshal([]byte(readFile(t, file)), &cfg)
	if len(cfg.Inputs) != 2 || cfg.Inputs[0]["id"] != "theirs" || cfg.Inputs[1]["id"] != "mirabase-api-key" || cfg.Inputs[1]["password"] != true {
		t.Fatalf("inputs: %v", cfg.Inputs)
	}
	if cfg.Servers["mirabase"]["type"] != "http" {
		t.Fatalf("servers: %v", cfg.Servers)
	}
	if s := r.one(Options{Host: "vscode"}); s.Status != Unchanged {
		t.Fatalf("second run: %+v", s)
	}
}

func TestClaudeDesktopKeepsAKeyThePersonPutIn(t *testing.T) {
	r := setup(t)
	r.env.GOOS = "darwin"
	file := filepath.Join(r.env.Home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
	s := r.one(Options{Host: "claude-desktop", APIURL: "http://127.0.0.1:4010"})
	if s.Status != Written || s.File != file || !strings.Contains(s.Note, "replace the placeholder") {
		t.Fatalf("%+v", s)
	}
	got := readFile(t, file)
	if !strings.Contains(got, `"Bearer <your Mirabase API key>"`) || !strings.Contains(got, `"--allow-http"`) || !strings.Contains(got, `"http://127.0.0.1:4010/mcp/lean"`) {
		t.Fatal(got)
	}
	os.WriteFile(file, []byte(strings.Replace(got, "Bearer <your Mirabase API key>", "Bearer theirs", 1)), 0o600)
	s = r.one(Options{Host: "claude-desktop", APIURL: "https://kb.example.com", Tools: "full"})
	if s.Status != Written || s.Note != "" {
		t.Fatalf("%+v", s)
	}
	if got = readFile(t, file); !strings.Contains(got, `"Bearer theirs"`) || strings.Contains(got, "--allow-http") || !strings.Contains(got, `"https://kb.example.com/mcp"`) {
		t.Fatal(got)
	}
}

func TestWindsurfWritesEveryLocationThatExists(t *testing.T) {
	r := setup(t)
	a := filepath.Join(r.env.Home, ".codeium", "windsurf", "mcp_config.json")
	b := filepath.Join(r.env.Home, ".config", "devin", "mcp_config.json")
	if steps := r.connect(Options{Host: "windsurf"}); len(steps) != 1 || steps[0].File != a {
		t.Fatalf("%+v", steps)
	}
	os.MkdirAll(filepath.Dir(b), 0o755)
	steps := r.connect(Options{Host: "windsurf"})
	if len(steps) != 2 || steps[0].Status != Unchanged || steps[1].Status != Written || steps[1].File != b {
		t.Fatalf("%+v", steps)
	}
	if !strings.Contains(readFile(t, b), `"serverUrl"`) {
		t.Fatal(readFile(t, b))
	}
}

// At user scope Claude Code is never changed from here: its command stores the key in ~/.claude.json, so the command
// is printed for the person to run, nothing is executed, and ~/.claude.json is not read.
func TestClaudeCodeUserScopePrintsTheCommandOnly(t *testing.T) {
	r := setup(t)
	const cmd = `claude mcp add --transport http --scope user mirabase https://api.mirabase.io/mcp/lean --header "Authorization: Bearer $MIRABASE_API_KEY"`
	state := filepath.Join(r.env.Home, ".claude.json")
	// A state file that already lists the server changes nothing: it is not consulted. Unreadable, it is no error.
	os.WriteFile(state, []byte(`{"mcpServers":{"mirabase":{"type":"http","url":"https://api.mirabase.io/mcp/lean"}}}`), 0o000)
	for _, dry := range []bool{true, false} {
		s := r.one(Options{Host: "claude-code", DryRun: dry})
		if s.Status != Manual || s.Snippet != cmd || s.File != "" || !strings.Contains(s.Note, "--project") {
			t.Fatalf("dry=%v: %+v", dry, s)
		}
	}
	if Pending(r.connect(Options{Host: "claude-code", DryRun: true})) {
		t.Fatal("printing a command is not a pending change")
	}
	if ents, _ := os.ReadDir(r.env.Home); len(ents) != 1 {
		t.Fatalf("something was written: %v", ents)
	}
}

func TestASymlinkedConfigStaysALink(t *testing.T) {
	r := setup(t)
	real := filepath.Join(r.env.Home, "dotfiles", "cursor-mcp.json")
	link := filepath.Join(r.env.Home, ".cursor", "mcp.json")
	os.MkdirAll(filepath.Dir(real), 0o755)
	os.MkdirAll(filepath.Dir(link), 0o755)
	os.WriteFile(real, []byte("{}\n"), 0o644)
	if err := os.Symlink(real, link); err != nil {
		t.Skip(err)
	}
	if s := r.one(Options{Host: "cursor", DryRun: true}); s.Status != WouldWrite || s.File != link || filepath.Base(s.Target) != "cursor-mcp.json" {
		t.Fatalf("the plan does not name the link's target: %+v", s)
	}
	r.one(Options{Host: "cursor"})
	if fi, _ := os.Lstat(link); fi.Mode()&os.ModeSymlink == 0 {
		t.Fatal("the link was replaced by a file")
	}
	if !strings.Contains(readFile(t, real), `"mirabase"`) {
		t.Fatal(readFile(t, real))
	}
}

func TestOptionsAreRefusedBeforeAnythingIsWritten(t *testing.T) {
	r := setup(t)
	for name, o := range map[string]Options{
		"unknown host":        {Host: "emacs", APIURL: "https://api.mirabase.io"},
		"tools":               {Host: "cursor", APIURL: "https://api.mirabase.io", Tools: "all"},
		"a key as --key-env":  {Host: "cursor", APIURL: "https://api.mirabase.io", KeyEnv: "mb_live_abc"},
		"plain http, public":  {Host: "cursor", APIURL: "http://kb.example.com"},
		"password in the URL": {Host: "cursor", APIURL: "https://user:pw@kb.example.com"},
		"not an address":      {Host: "cursor", APIURL: "kb.example.com"},
	} {
		if _, err := Connect(r.env, o); err == nil {
			t.Errorf("%s: accepted", name)
		} else if strings.Contains(err.Error(), "pw@") || strings.Contains(err.Error(), "mb_live_abc") {
			t.Errorf("%s: the message repeats a secret: %v", name, err)
		}
	}
	if ents, _ := os.ReadDir(r.env.Home); len(ents) != 0 {
		t.Fatalf("something was written: %v", ents)
	}
}
