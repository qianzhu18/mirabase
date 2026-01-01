// Package pathkey mirrors the server's path_key comparison rules and path validation.
//
// The server compares names after NFKC and case folding, and the local tree must do the same. Otherwise foo and FOO are
// two local files that upload to one path, and the later write silently overwrites the earlier one.
package pathkey

import (
	"errors"
	"path"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/cases"
	"golang.org/x/text/unicode/norm"
)

// Limits match the server's.
const (
	MaxDepth     = 64
	MaxPathBytes = 4096
	MaxNameBytes = 255
)

// Key returns the comparison key of a name.
func Key(name string) string {
	// cases.Caser is not safe for concurrent use, so a new one is made per call.
	folder := cases.Fold()
	k := name
	for range 2 {
		k = norm.NFKC.String(k)
		k = folder.String(k)
		k = strings.Map(func(r rune) rune {
			if ignorable(r) {
				return -1
			}
			return r
		}, k)
	}
	return k
}

func ignorable(r rune) bool {
	return unicode.Is(unicode.Other_Default_Ignorable_Code_Point, r) ||
		unicode.Is(unicode.Variation_Selector, r) ||
		(unicode.Is(unicode.Cf, r) && !forbiddenRune(r))
}

func forbiddenRune(r rune) bool {
	switch {
	case r == '\\', unicode.IsControl(r), r == 0x2028, r == 0x2029:
		return true
	case r >= 0x202A && r <= 0x202E, r >= 0x2066 && r <= 0x2069:
		return true
	}
	return false
}

// ErrInvalid means the server would reject the path. Rejecting it locally is easier to diagnose than a failed upload.
var ErrInvalid = errors.New("invalid path")

// Validate checks an absolute path with the same rejection rules as the server's paths/normalize.ts.
func Validate(p string) error {
	if p == "/" {
		return nil
	}
	if !strings.HasPrefix(p, "/") || len(p) > MaxPathBytes {
		return ErrInvalid
	}
	parts := strings.Split(p[1:], "/")
	if len(parts) > MaxDepth {
		return ErrInvalid
	}
	for _, n := range parts {
		if err := ValidateName(n); err != nil {
			return err
		}
	}
	return nil
}

// ValidateName checks a single name.
func ValidateName(n string) error {
	if n == "" || n == "." || n == ".." || len(n) > MaxNameBytes {
		return ErrInvalid
	}
	if strings.TrimSpace(n) != n || !utf8.ValidString(n) {
		return ErrInvalid
	}
	nk := norm.NFKC.String(n)
	if nk == "." || nk == ".." || strings.ContainsAny(nk, `/\`) {
		return ErrInvalid
	}
	for _, r := range n {
		if forbiddenRune(r) {
			return ErrInvalid
		}
	}
	if Key(n) == "" {
		return ErrInvalid
	}
	return nil
}

// Join returns the path of name under dir.
func Join(dir, name string) string {
	if dir == "/" || dir == "" {
		return "/" + name
	}
	return dir + "/" + name
}

// Split splits p into its parent directory and name.
func Split(p string) (string, string) {
	d, n := path.Split(p)
	if len(d) > 1 {
		d = d[:len(d)-1]
	}
	if d == "" {
		d = "/"
	}
	return d, n
}

// Within reports whether p equals root or lies under it.
func Within(p, root string) bool {
	return p == root || root == "/" || strings.HasPrefix(p, root+"/")
}

// Display returns a path from the server for a line of terminal output. A path with a control or formatting
// character (an escape sequence, a line break, a direction override) or invalid UTF-8 is quoted with those escaped,
// so it cannot move the cursor, start a new line or reorder what is shown; any other path is returned as it is.
func Display(p string) string {
	if !utf8.ValidString(p) || strings.ContainsFunc(p, func(r rune) bool { return unicode.IsControl(r) || unicode.Is(unicode.Cf, r) }) {
		return strconv.QuoteToGraphic(p)
	}
	return p
}
