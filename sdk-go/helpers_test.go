package mirabase

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync"
	"testing"
	"time"
)

const testKey = "mb_test_0123456789abcdef"

func withSleep(f func(context.Context, time.Duration) error) Option {
	return func(c *clientConfig) { c.sleep = f }
}

func withJitter(f func() float64) Option { return func(c *clientConfig) { c.jitter = f } }

func withStreamIdle(d time.Duration) Option { return func(c *clientConfig) { c.streamIdle = d } }

type recorded struct {
	Method string
	Path   string
	// RawURI is the request target as sent, with its escaping.
	RawURI string
	Query  map[string][]string
	Header http.Header
	Body   []byte
}

type reply func(w http.ResponseWriter, r *recorded)

// fakeServer is a stand-in for the API on a real socket, so the transport is exercised.
type fakeServer struct {
	*httptest.Server
	mu       sync.Mutex
	requests []recorded
	queued   map[string][]reply
	routes   map[string]reply
}

func newFakeServer(t *testing.T) *fakeServer {
	t.Helper()
	f := &fakeServer{queued: map[string][]reply{}, routes: map[string]reply{}}
	f.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		rec := recorded{Method: r.Method, Path: r.URL.Path, RawURI: r.RequestURI, Query: r.URL.Query(), Header: r.Header.Clone(), Body: body}
		key := r.Method + " " + r.URL.Path
		f.mu.Lock()
		f.requests = append(f.requests, rec)
		var handler reply
		if q := f.queued[key]; len(q) > 0 {
			handler, f.queued[key] = q[0], q[1:]
		} else {
			handler = f.routes[key]
		}
		f.mu.Unlock()
		if handler == nil {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(404)
			_, _ = io.WriteString(w, `{"error":{"code":"not_found","status":404,"message":"no route `+key+`","request_id":"req_fake","retryable":false}}`)
			return
		}
		handler(w, &rec)
	}))
	t.Cleanup(f.Close)
	return f
}

func (f *fakeServer) route(method, path string, h reply) *fakeServer {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.routes[method+" "+path] = h
	return f
}

func (f *fakeServer) queue(method, path string, h reply) *fakeServer {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.queued[method+" "+path] = append(f.queued[method+" "+path], h)
	return f
}

func (f *fakeServer) to(method, path string) []recorded {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []recorded
	for _, r := range f.requests {
		if r.Method == method && r.Path == path {
			out = append(out, r)
		}
	}
	return out
}

func jsonReply(status int, body string, headers ...string) reply {
	return func(w http.ResponseWriter, _ *recorded) {
		for i := 0; i+1 < len(headers); i += 2 {
			w.Header().Set(headers[i], headers[i+1])
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	}
}

func apiError(status int, code string, extra string, headers ...string) reply {
	retryable := "false"
	if status == 429 || status >= 500 {
		retryable = "true"
	}
	body := `{"error":{"code":"` + code + `","status":` + itoaStatus(status) + `,"message":"` + code + ` happened","request_id":"req_123","retryable":` + retryable + extra + `}}`
	return jsonReply(status, body, headers...)
}

func itoaStatus(n int) string { return strconv.Itoa(n) }

// newTestClient talks to the fake server, records backoff waits instead of sleeping, and uses full jitter 1.
func newTestClient(t *testing.T, f *fakeServer, opts ...Option) (*Client, *[]time.Duration) {
	t.Helper()
	var mu sync.Mutex
	sleeps := &[]time.Duration{}
	base := []Option{
		WithAPIKey(testKey), WithBaseURL(f.URL),
		withSleep(func(_ context.Context, d time.Duration) error {
			mu.Lock()
			*sleeps = append(*sleeps, d)
			mu.Unlock()
			return nil
		}),
		withJitter(func() float64 { return 1 }),
	}
	c, err := NewClient(append(base, opts...)...)
	if err != nil {
		t.Fatal(err)
	}
	return c, sleeps
}

const spaceJSON = `{"id":"spc_default","name":"Default","is_default":true,"access_role":"owner","created_at":"2026-11-01T00:00:00Z","updated_at":"2026-11-01T00:00:00Z"}`

func (f *fakeServer) withDefaultSpace() *fakeServer {
	return f.route("GET", "/v2/spaces/default", jsonReply(200, spaceJSON))
}
