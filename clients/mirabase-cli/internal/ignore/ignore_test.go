package ignore

import "testing"

func TestDefaults(t *testing.T) {
	m := New("")
	for _, c := range []struct {
		p     string
		dir   bool
		known bool
		want  bool
	}{
		{"/.git", true, true, true},
		{"/.git", false, false, true}, // a worktree's .git is a pointer file; it matches when the type is unknown
		{"/a/.git/config", false, true, true},
		{"/node_modules/x/y.js", false, true, true},
		{"/pkg/node_modules", true, true, true},
		{"/.venv/bin/python", false, true, true},
		{"/src/__pycache__/m.pyc", false, true, true},
		{"/a/.DS_Store", false, true, true},
		{"/src/main.go", false, true, false},
		{"/node_modules.txt", false, true, false},
		{"/.gitignore", false, true, false},
		// pull's record of what it downloaded is local bookkeeping: sync and mount never upload it.
		{"/.mirabase-pull.json", false, true, true},
		{"/notes/.mirabase-pull.json", false, true, true},
		{"/.mirabase-pull.json.md", false, true, false},
		{"/notes/.mirabase-pull-0a1b2c3d4e5f.tmp", false, true, true},
		{"/.mirabase-pull-notes.md", false, true, false},
	} {
		if got := m.Match(c.p, c.dir, c.known); got != c.want {
			t.Errorf("%s: got %v", c.p, got)
		}
	}
}

func TestUserRules(t *testing.T) {
	m := New("*.log\n/build/\n!keep.log\n!node_modules/\ndocs/**/draft.md\n")
	for p, want := range map[string]bool{
		"/a/b.log":             true,
		"/keep.log":            false,
		"/build/out":           true,
		"/src/build/out":       false,
		"/node_modules/a.js":   false,
		"/docs/x/y/draft.md":   true,
		"/docs/draft.md":       true,
		"/other/docs/draft.md": false,
	} {
		if got := m.Match(p, false, true); got != want {
			t.Errorf("%s: got %v", p, got)
		}
	}
}

func TestSecretsIgnoredByDefault(t *testing.T) {
	m := New("")
	for p, want := range map[string]bool{
		"/.env":                        true,
		"/app/.env.local":              true,
		"/.env.production":             true,
		"/.env.example":                false,
		"/app/.env.sample":             false,
		"/certs/server.pem":            true,
		"/talks/deck.key":              false, // Keynote
		"/home/id_ed25519":             true,
		"/home/id_ed25519.pub":         false,
		"/.npmrc":                      true,
		"/.aws/credentials":            true,
		"/gcp/service-account-ci.json": true,
		"/credentials.json":            true,
		"/infra/prod.tfvars":           true,
		"/notes/keys.md":               false,
		"/src/monkey.go":               false,
		"/environment.md":              false,
	} {
		if got := m.Match(p, false, true); got != want {
			t.Errorf("%s: got %v, want %v", p, got, want)
		}
	}
}

func TestSecretsOptIn(t *testing.T) {
	m := New("!.env\n!*.pem\n")
	for p, want := range map[string]bool{
		"/.env":            false,
		"/a/cert.pem":      false,
		"/.env.local":      true,
		"/.env.production": true,
	} {
		if got := m.Match(p, false, true); got != want {
			t.Errorf("%s: got %v, want %v", p, got, want)
		}
	}
}
