package api

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
)

// refusing answers every request with 401, so a test of the hosted default never leaves the process.
type refusing struct{ hosts []string }

func (r *refusing) RoundTrip(req *http.Request) (*http.Response, error) {
	r.hosts = append(r.hosts, req.URL.Scheme+"://"+req.URL.Host)
	body := `{"error":{"code":"unauthorized","message":"invalid API key","status":401}}`
	return &http.Response{StatusCode: http.StatusUnauthorized, Header: http.Header{"Content-Type": {"application/json"}},
		Body: io.NopCloser(strings.NewReader(body)), Request: req}, nil
}

func call(t *testing.T, c *Client) *Error {
	t.Helper()
	_, err := c.do(context.Background(), http.MethodGet, "/v2/whoami", reqOpts{})
	var e *Error
	if !errors.As(err, &e) || e.Status != http.StatusUnauthorized {
		t.Fatalf("want a 401 *Error, got %v", err)
	}
	return e
}

func TestImplicitDefaultURLNamesItselfOn401(t *testing.T) {
	t.Setenv("MIRABASE_API_URL", "")
	rt := &refusing{}
	c := New(DefaultBaseURL, "mb_live_selfhosted")
	c.http = &http.Client{Transport: rt}
	e := call(t, c)
	if len(rt.hosts) != 1 || rt.hosts[0] != DefaultBaseURL {
		t.Fatalf("request went to %v", rt.hosts)
	}
	if !strings.Contains(e.Message, "Mirabase Cloud") || !strings.Contains(e.Error(), "set MIRABASE_API_URL") {
		t.Fatalf("401 does not say the URL was the default: %q", e.Error())
	}

	t.Setenv("MIRABASE_API_URL", DefaultBaseURL)
	c = New(DefaultBaseURL, "k")
	c.http = &http.Client{Transport: &refusing{}}
	if e := call(t, c); strings.Contains(e.Message, "Mirabase Cloud") {
		t.Fatalf("a URL that was given keeps the server's message: %q", e.Message)
	}
}
