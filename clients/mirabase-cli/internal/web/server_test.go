package web

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/connect"
)

func testEnv(t *testing.T) *connect.Env {
	t.Helper()
	home := t.TempDir()
	cwd := t.TempDir()
	return &connect.Env{
		Home:   home,
		GOOS:   "darwin",
		Cwd:    cwd,
		Getenv: func(string) string { return "" },
	}
}

func TestDashboardServesIndexAndMasksKey(t *testing.T) {
	srv, err := NewServer(Options{
		Client:  api.New("http://127.0.0.1:4010", "mb_live_secret_token_123456"),
		WorkDir: "/tmp/work",
		Version: "test-v1",
		Env:     testEnv(t),
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}

	req := httptest.NewRequest(http.MethodGet, "/", nil)
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "Mirabase Local Dashboard") {
		t.Fatalf("GET / failed: status=%d", rec.Code)
	}

	req = httptest.NewRequest(http.MethodGet, "/api/status", nil)
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/status status=%d", rec.Code)
	}
	body := rec.Body.String()
	if strings.Contains(body, "mb_live_secret_token_123456") {
		t.Fatalf("/api/status leaked full API key: %s", body)
	}
	var st map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatalf("decode status: %v", err)
	}
	if st["connected"] != true || st["key_hint"] != "mb_live_secr..." {
		t.Fatalf("unexpected status payload: %v", st)
	}
}

func TestAgentsScanReturnsAllHosts(t *testing.T) {
	srv, err := NewServer(Options{
		Client: api.New("http://127.0.0.1:4010", ""),
		Env:    testEnv(t),
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}

	req := httptest.NewRequest(http.MethodGet, "/api/agents?tools=lean", nil)
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/agents status=%d", rec.Code)
	}
	var resp struct {
		Data []agentStatusItem `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode agents: %v", err)
	}
	if len(resp.Data) != len(connect.Hosts) {
		t.Fatalf("expected %d hosts, got %d", len(connect.Hosts), len(resp.Data))
	}
	for _, item := range resp.Data {
		if item.Status == "error" {
			t.Fatalf("host %s returned error: %+v", item.Host, item.Steps)
		}
	}
}

func TestProxyForwardsAuthAndBlocksNonV2Paths(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer mb_live_test_123" {
			http.Error(w, "missing auth", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"path":"` + r.URL.Path + `"}`))
	}))
	defer upstream.Close()

	srv, err := NewServer(Options{
		Client: api.New(upstream.URL, "mb_live_test_123"),
		Env:    testEnv(t),
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}

	// Valid /v2/ path is proxied with Authorization.
	req := httptest.NewRequest(http.MethodGet, "/api/mirabase/v2/queue", nil)
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"/v2/queue"`) {
		t.Fatalf("proxy /v2/queue failed: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Disallowed path is blocked.
	req = httptest.NewRequest(http.MethodGet, "/api/mirabase/etc/passwd", nil)
	rec = httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for disallowed proxy path, got %d", rec.Code)
	}
}
