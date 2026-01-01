// Package logx is the CLI's only log output. All text passes through Redact, so the API key never reaches a log.
package logx

import (
	"fmt"
	"os"
	"regexp"
	"strings"
	"sync"
)

var (
	mu       sync.Mutex
	secrets  []string
	patterns = []*regexp.Regexp{
		regexp.MustCompile(`(?i)bearer\s+[^\s"']+`),
		regexp.MustCompile(`mb_(live|test)_[A-Za-z0-9_\-]+`),
	}
	userinfo = regexp.MustCompile(`://[^/@\s]+@`)
)

// AddSecret registers a literal that must never appear in a log.
func AddSecret(s string) {
	if s == "" {
		return
	}
	mu.Lock()
	defer mu.Unlock()
	secrets = append(secrets, s)
}

// Redact masks registered literals and anything shaped like a credential.
func Redact(s string) string {
	mu.Lock()
	list := secrets
	mu.Unlock()
	for _, sec := range list {
		s = strings.ReplaceAll(s, sec, "[redacted]")
	}
	for _, p := range patterns {
		s = p.ReplaceAllString(s, "[redacted]")
	}
	return userinfo.ReplaceAllString(s, "://[redacted]@")
}

// Printf writes one line to stderr.
func Printf(format string, args ...any) {
	fmt.Fprintln(os.Stderr, Redact(fmt.Sprintf(format, args...)))
}
