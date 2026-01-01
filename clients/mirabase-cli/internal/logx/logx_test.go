package logx

import (
	"strings"
	"testing"
)

func TestRedact(t *testing.T) {
	AddSecret("plain-secret-value")
	for _, in := range []string{
		"key plain-secret-value leaked",
		"Authorization: Bearer abc.def",
		"mb_live_abcDEF123",
		"https://user:tok@example.com/x.git",
	} {
		out := Redact(in)
		for _, bad := range []string{"plain-secret-value", "abc.def", "mb_live_abcDEF123", "user:tok"} {
			if strings.Contains(out, bad) {
				t.Errorf("%q not redacted: %q", in, out)
			}
		}
	}
}
