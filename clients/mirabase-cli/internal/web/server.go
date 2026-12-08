// Package web serves the local Mirabase dashboard and agent management UI.
package web

import (
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"runtime"
	"strings"
	"sync"

	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/api"
	"github.com/mirabase/mirabase/clients/mirabase-cli/internal/connect"
)

//go:embed assets/*
var embeddedAssets embed.FS

// Options configures the local dashboard server.
type Options struct {
	Client  *api.Client
	WorkDir string
	Version string
	Env     *connect.Env
}

// Server handles HTTP requests for the local Mirabase dashboard.
type Server struct {
	mu      sync.RWMutex
	client  *api.Client
	workDir string
	version string
	env     connect.Env
	mux     *http.ServeMux
}

// NewServer constructs a dashboard Server.
func NewServer(opts Options) (*Server, error) {
	if opts.Client == nil {
		c, err := api.NewOptionalFromEnv()
		if err != nil {
			return nil, err
		}
		opts.Client = c
	}
	wd := opts.WorkDir
	if wd == "" {
		wd, _ = os.Getwd()
	}
	env := connect.Env{GOOS: runtime.GOOS, Cwd: wd, Getenv: os.Getenv}
	if opts.Env != nil {
		env = *opts.Env
	} else {
		env.Home, _ = os.UserHomeDir()
	}
	if env.Getenv == nil {
		env.Getenv = os.Getenv
	}
	ver := opts.Version
	if ver == "" {
		ver = "dev"
	}

	s := &Server{
		client:  opts.Client,
		workDir: wd,
		version: ver,
		env:     env,
		mux:     http.NewServeMux(),
	}
	s.routes()
	return s, nil
}

// Handler returns the HTTP handler for the dashboard.
func (s *Server) Handler() http.Handler {
	return s.mux
}

func (s *Server) routes() {
	sub, err := fs.Sub(embeddedAssets, "assets")
	if err != nil {
		panic(err)
	}
	fileSrv := http.FileServer(http.FS(sub))

	s.mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" {
			http.NotFound(w, r)
			return
		}
		data, err := fs.ReadFile(sub, "index.html")
		if err != nil {
			http.Error(w, "dashboard asset missing", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write(data)
	})
	s.mux.Handle("/assets/", http.StripPrefix("/assets/", fileSrv))
	s.mux.HandleFunc("/api/status", s.handleStatus)
	s.mux.HandleFunc("/api/config", s.handleConfig)
	s.mux.HandleFunc("/api/agents", s.handleAgents)
	s.mux.HandleFunc("/api/agents/connect", s.handleAgentsConnect)
	s.mux.HandleFunc("/api/mirabase/", s.handleMirabaseProxy)
}

func (s *Server) getClient() *api.Client {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.client
}

func (s *Server) effectiveEnv() connect.Env {
	c := s.getClient()
	baseEnv := s.env
	return connect.Env{
		Home: baseEnv.Home,
		GOOS: baseEnv.GOOS,
		Cwd:  baseEnv.Cwd,
		Getenv: func(k string) string {
			if k == "MIRABASE_API_URL" && c != nil && c.BaseURL != "" {
				return c.BaseURL
			}
			return baseEnv.Getenv(k)
		},
	}
}

func (s *Server) handleStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	c := s.getClient()
	baseURL := api.DefaultBaseURL
	if c != nil && c.BaseURL != "" {
		baseURL = c.BaseURL
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"connected":   c.HasKey(),
		"base_url":    baseURL,
		"key_hint":    c.KeyHint(),
		"work_dir":    s.workDir,
		"cli_version": s.version,
	})
}

func (s *Server) handleConfig(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var req struct {
		BaseURL string `json:"base_url"`
		APIKey  string `json:"api_key"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid json: "+err.Error())
		return
	}
	base := strings.TrimSpace(req.BaseURL)
	if base == "" {
		base = s.getClient().BaseURL
	}
	if err := api.CheckBaseURL(base); err != nil {
		writeJSONError(w, http.StatusBadRequest, err.Error())
		return
	}
	key := strings.TrimSpace(req.APIKey)
	s.mu.Lock()
	if key == "" && s.client != nil && s.client.HasKey() {
		s.client = s.client.WithBaseURL(base)
	} else {
		s.client = api.New(base, key)
	}
	c := s.client
	s.mu.Unlock()

	writeJSON(w, http.StatusOK, map[string]any{
		"connected": c.HasKey(),
		"base_url":  c.BaseURL,
		"key_hint":  c.KeyHint(),
	})
}

type agentStatusItem struct {
	Host   string         `json:"host"`
	Name   string         `json:"name"`
	Status string         `json:"status"`
	Steps  []connect.Step `json:"steps"`
}

func (s *Server) handleAgents(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	q := r.URL.Query()
	project := q.Get("project") == "true" || q.Get("project") == "1"
	tools := q.Get("tools")
	if tools == "" {
		tools = "lean"
	}
	keyEnv := q.Get("key_env")

	env := s.effectiveEnv()
	apiURL := ""
	if c := s.getClient(); c != nil {
		apiURL = c.BaseURL
	}
	items := make([]agentStatusItem, 0, len(connect.Hosts))
	for _, host := range connect.Hosts {
		steps, err := connect.Connect(env, connect.Options{
			Host:    host,
			APIURL:  apiURL,
			Project: project,
			Tools:   tools,
			KeyEnv:  keyEnv,
			DryRun:  true,
		})
		status := "pending"
		if err != nil {
			status = "error"
			steps = []connect.Step{{Host: host, Status: connect.Failed, Note: err.Error()}}
		} else {
			status = summarizeSteps(steps)
		}
		items = append(items, agentStatusItem{
			Host:   host,
			Name:   connect.HostName(host),
			Status: status,
			Steps:  steps,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"data": items})
}

func summarizeSteps(steps []connect.Step) string {
	hasUnchanged := false
	hasPending := false
	hasManual := false
	hasFailed := false
	for _, st := range steps {
		switch st.Status {
		case connect.Unchanged, connect.Written:
			hasUnchanged = true
		case connect.WouldWrite:
			hasPending = true
		case connect.Manual:
			hasManual = true
		case connect.Failed:
			hasFailed = true
		}
	}
	switch {
	case hasFailed:
		return "error"
	case hasPending:
		return "pending"
	case hasUnchanged:
		return "connected"
	case hasManual:
		return "manual"
	default:
		return "skipped"
	}
}

func (s *Server) handleAgentsConnect(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	var req struct {
		Host     string `json:"host"`
		Project  bool   `json:"project"`
		Tools    string `json:"tools"`
		KeyEnv   string `json:"key_env"`
		IssueKey bool   `json:"issue_key"`
		SpaceID  string `json:"space_id"`
		Role     string `json:"role"`
		KeyName  string `json:"key_name"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&req); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid json: "+err.Error())
		return
	}
	if req.Tools == "" {
		req.Tools = "lean"
	}

	env := s.effectiveEnv()
	apiURL := ""
	if c := s.getClient(); c != nil {
		apiURL = c.BaseURL
	}
	steps, err := connect.Connect(env, connect.Options{
		Host:    req.Host,
		APIURL:  apiURL,
		Project: req.Project,
		Tools:   req.Tools,
		KeyEnv:  req.KeyEnv,
		DryRun:  false,
	})
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, err.Error())
		return
	}

	var issued *issuedAgentKey
	var issueErr string
	if req.IssueKey {
		c := s.getClient()
		if !c.HasKey() {
			issueErr = "API key is not configured in dashboard; skipped scoped key creation"
		} else {
			name := strings.TrimSpace(req.KeyName)
			if name == "" {
				name = req.Host + "-agent"
			}
			k, err := s.issueScopedAgentKey(r.Context(), c, name, req.SpaceID, req.Role)
			if err != nil {
				issueErr = err.Error()
			} else {
				issued = k
			}
		}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"host":       req.Host,
		"name":       connect.HostName(req.Host),
		"status":     summarizeSteps(steps),
		"steps":      steps,
		"issued_key": issued,
		"issue_err":  issueErr,
	})
}

type issuedAgentKey struct {
	AgentID      string   `json:"agent_id"`
	KeyID        string   `json:"key_id"`
	Token        string   `json:"token"`
	Capabilities []string `json:"capabilities"`
	SpaceID      string   `json:"space_id,omitempty"`
}

func (s *Server) issueScopedAgentKey(ctx context.Context, c *api.Client, name, spaceID, role string) (*issuedAgentKey, error) {
	caps := []string{"knowledge:read"}
	memberRole := "viewer"
	switch role {
	case "editor":
		caps = []string{"knowledge:read", "knowledge:write"}
		memberRole = "editor"
	case "editor_confirm":
		caps = []string{"knowledge:read", "knowledge:write", "memory:confirm"}
		memberRole = "editor"
	}

	prnReq, _ := json.Marshal(map[string]any{
		"kind":               "agent",
		"grant_capabilities": caps,
	})
	st, _, body, err := c.RawRequest(ctx, http.MethodPost, "/v2/principals", prnReq, "application/json")
	if err != nil {
		return nil, err
	}
	if st < 200 || st >= 300 {
		return nil, fmt.Errorf("create principal failed (HTTP %d): %s", st, strings.TrimSpace(string(body)))
	}
	var prnResp struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(body, &prnResp); err != nil || prnResp.ID == "" {
		return nil, errors.New("unexpected principal response")
	}

	keyPayload := map[string]any{
		"actor_id":           prnResp.ID,
		"name":               name,
		"grant_capabilities": caps,
	}
	if spaceID != "" {
		keyPayload["allowed_space_ids"] = []string{spaceID}
	}
	keyReq, _ := json.Marshal(keyPayload)
	st, _, body, err = c.RawRequest(ctx, http.MethodPost, "/v2/api-keys", keyReq, "application/json")
	if err != nil {
		return nil, err
	}
	if st < 200 || st >= 300 {
		return nil, fmt.Errorf("create api key failed (HTTP %d): %s", st, strings.TrimSpace(string(body)))
	}
	var keyResp struct {
		ID    string `json:"id"`
		Token string `json:"token"`
	}
	if err := json.Unmarshal(body, &keyResp); err != nil || keyResp.Token == "" {
		return nil, errors.New("unexpected api-key response")
	}

	if spaceID != "" {
		memberBody := map[string]any{"role": memberRole}
		if memberRole == "editor" {
			memberBody["write_mode"] = "direct"
		}
		mb, _ := json.Marshal(memberBody)
		st, _, mResp, err := c.RawRequest(ctx, http.MethodPut, "/v2/spaces/"+spaceID+"/members/"+prnResp.ID, mb, "application/json")
		if err != nil {
			return nil, err
		}
		if st < 200 || st >= 300 {
			return nil, fmt.Errorf("assign space member failed (HTTP %d): %s", st, strings.TrimSpace(string(mResp)))
		}
	}

	return &issuedAgentKey{
		AgentID:      prnResp.ID,
		KeyID:        keyResp.ID,
		Token:        keyResp.Token,
		Capabilities: caps,
		SpaceID:      spaceID,
	}, nil
}

func (s *Server) handleMirabaseProxy(w http.ResponseWriter, r *http.Request) {
	c := s.getClient()
	if !c.HasKey() {
		writeJSONError(w, http.StatusUnauthorized, "MIRABASE_API_KEY is not configured in dashboard")
		return
	}
	targetPath := strings.TrimPrefix(r.URL.Path, "/api/mirabase")
	if targetPath != "/health" && !strings.HasPrefix(targetPath, "/v2/") && targetPath != "/v2" {
		writeJSONError(w, http.StatusForbidden, "only /health and /v2/* endpoints may be proxied")
		return
	}
	if r.URL.RawQuery != "" {
		targetPath += "?" + r.URL.RawQuery
	}
	var body []byte
	if r.Body != nil {
		var err error
		body, err = io.ReadAll(io.LimitReader(r.Body, 16*1024*1024))
		if err != nil {
			writeJSONError(w, http.StatusBadRequest, "failed to read request body")
			return
		}
	}
	st, ct, respBody, err := c.RawRequest(r.Context(), r.Method, targetPath, body, r.Header.Get("Content-Type"))
	if err != nil {
		writeJSONError(w, http.StatusBadGateway, err.Error())
		return
	}
	if ct != "" {
		w.Header().Set("Content-Type", ct)
	} else {
		w.Header().Set("Content-Type", "application/json")
	}
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(st)
	_, _ = w.Write(respBody)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func writeJSONError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]any{"error": msg})
}
