package mirabase

import (
	"net/url"
	"strconv"
)

// urlValues drops empty values, the way the other SDKs leave undefined parameters out.
func urlValues(m map[string]string) url.Values {
	q := url.Values{}
	for k, v := range m {
		if v != "" {
			q.Set(k, v)
		}
	}
	return q
}

func itoa(n int) string {
	if n == 0 {
		return ""
	}
	return strconv.Itoa(n)
}

func boolParam(b *bool) string {
	if b == nil {
		return ""
	}
	return strconv.FormatBool(*b)
}

// Bool returns a pointer to b, for optional boolean params.
func Bool(b bool) *bool { return &b }

// Float returns a pointer to f, for optional number params.
func Float(f float64) *float64 { return &f }
