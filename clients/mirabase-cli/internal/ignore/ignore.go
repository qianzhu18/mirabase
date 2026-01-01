// Package ignore implements the default ignore rules and .mirabaseignore, which uses gitignore syntax.
package ignore

import (
	"bufio"
	"regexp"
	"strings"
)

// Defaults are the paths ignored by default. The last two are mirabase pull's record of what it downloaded
// (pull.ManifestName) and the temporary files it downloads into: local bookkeeping that sync and mount must not upload.
var Defaults = []string{".git/", "node_modules/", ".venv/", "__pycache__/", ".DS_Store", ".mirabase-pull.json", ".mirabase-pull-*.tmp"}

// Secrets are files that usually hold credentials, ignored by default after Defaults. The patterns follow common
// .gitignore templates: environment files (but not their committed examples), private keys and certificates bundles,
// and credential files of common tools. A user rule such as !.env in .mirabaseignore uploads one again.
var Secrets = []string{
	".env", ".env.*", "!.env.example", "!.env.sample", "!.env.template", "!.env.dist",
	// Not *.key: Keynote documents use that extension. Add it to .mirabaseignore where it means a private key.
	"*.pem", "*.p12", "*.pfx", "*.jks", "*.keystore",
	"id_rsa", "id_dsa", "id_ecdsa", "id_ed25519",
	".netrc", ".npmrc", ".pypirc", ".git-credentials", ".htpasswd",
	".ssh/", ".aws/", ".gnupg/",
	"credentials.json", "service-account*.json", "*.tfvars", "terraform.tfstate*",
}

// SecretsSummary names the secret patterns briefly, for messages.
const SecretsSummary = ".env and .env.* (not .env.example), private keys (*.pem, *.p12, id_rsa...), credential files (.netrc, .npmrc, .aws/, credentials.json...)"

// FileName is the name of the user's rules file.
const FileName = ".mirabaseignore"

type rule struct {
	re      *regexp.Regexp
	negate  bool
	dirOnly bool
}

// Matcher decides whether a path stays local only.
type Matcher struct {
	rules []rule
}

// New builds a Matcher from the default rules and Secrets, followed by the user's rules, which can negate a default
// with !.
func New(userRules string) *Matcher {
	m := &Matcher{}
	for _, p := range Defaults {
		m.add(p)
	}
	for _, p := range Secrets {
		m.add(p)
	}
	sc := bufio.NewScanner(strings.NewReader(userRules))
	for sc.Scan() {
		m.add(sc.Text())
	}
	return m
}

func (m *Matcher) add(line string) {
	line = strings.TrimRight(line, " \t\r")
	if line == "" || strings.HasPrefix(line, "#") {
		return
	}
	r := rule{}
	if strings.HasPrefix(line, "!") {
		r.negate = true
		line = line[1:]
	} else if strings.HasPrefix(line, `\`) {
		line = line[1:]
	}
	if strings.HasSuffix(line, "/") {
		r.dirOnly = true
		line = strings.TrimRight(line, "/")
	}
	if line == "" {
		return
	}
	anchored := strings.Contains(line, "/")
	line = strings.TrimPrefix(line, "/")
	expr := "^"
	if !anchored {
		expr += "(?:.*/)?"
	}
	expr += translate(line) + "$"
	re, err := regexp.Compile(expr)
	if err != nil {
		return
	}
	r.re = re
	m.rules = append(m.rules, r)
}

func translate(p string) string {
	var b strings.Builder
	for i := 0; i < len(p); i++ {
		c := p[i]
		switch c {
		case '*':
			if i+1 < len(p) && p[i+1] == '*' {
				if i+2 < len(p) && p[i+2] == '/' {
					b.WriteString("(?:.*/)?")
					i += 2
				} else {
					b.WriteString(".*")
					i++
				}
			} else {
				b.WriteString("[^/]*")
			}
		case '?':
			b.WriteString("[^/]")
		case '[':
			j := strings.IndexByte(p[i:], ']')
			if j < 0 {
				b.WriteString(`\[`)
				continue
			}
			set := p[i+1 : i+j]
			if strings.HasPrefix(set, "!") {
				set = "^" + set[1:]
			}
			b.WriteString("[" + set + "]")
			i += j
		default:
			b.WriteString(regexp.QuoteMeta(string(c)))
		}
	}
	return b.String()
}

func (m *Matcher) one(rel string, isDir bool) (ignored, hit bool) {
	for _, r := range m.rules {
		if r.dirOnly && !isDir {
			continue
		}
		if r.re.MatchString(rel) {
			ignored, hit = !r.negate, true
		}
	}
	return ignored, hit
}

// Match reports whether the absolute path p (starting with /) is ignored. As in git, everything under an ignored
// directory is ignored. Pass known=false when it is unknown whether the last element is a directory: .git can be a
// directory or a worktree pointer file, and both match.
func (m *Matcher) Match(p string, isDir, known bool) bool {
	rel := strings.TrimPrefix(p, "/")
	if rel == "" {
		return false
	}
	parts := strings.Split(rel, "/")
	for i := 1; i < len(parts); i++ {
		if ig, _ := m.one(strings.Join(parts[:i], "/"), true); ig {
			return true
		}
	}
	if !known {
		if ig, hit := m.one(rel, true); hit {
			return ig
		}
		ig, _ := m.one(rel, false)
		return ig
	}
	ig, _ := m.one(rel, isDir)
	return ig
}
