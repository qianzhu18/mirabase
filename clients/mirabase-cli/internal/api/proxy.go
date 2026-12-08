package api

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
)

// NewOptionalFromEnv builds a Client from MIRABASE_API_URL and MIRABASE_API_KEY without failing when MIRABASE_API_KEY
// is unset, so local tools such as `mirabase web` can start and inspect host agents before a key is configured.
func NewOptionalFromEnv() (*Client, error) {
	base := strings.TrimSpace(os.Getenv("MIRABASE_API_URL"))
	if base == "" {
		base = DefaultBaseURL
	}
	if err := checkBaseURL(base); err != nil {
		return nil, err
	}
	key := strings.TrimSpace(os.Getenv("MIRABASE_API_KEY"))
	return New(base, key), nil
}

// CheckBaseURL validates that a Mirabase base URL uses HTTPS or a private-network HTTP host.
func CheckBaseURL(raw string) error {
	return checkBaseURL(raw)
}

// HasKey reports whether the client holds a non-empty API key.
func (c *Client) HasKey() bool {
	return c != nil && c.key != ""
}

// WithBaseURL returns a clone of c using base while preserving c's API key.
func (c *Client) WithBaseURL(base string) *Client {
	if c == nil {
		return New(base, "")
	}
	return New(base, c.key)
}

// KeyHint returns a masked prefix of the API key safe to show in local UIs.
func (c *Client) KeyHint() string {
	if c == nil || c.key == "" {
		return ""
	}
	if len(c.key) <= 12 {
		return c.key[:min(4, len(c.key))] + "..."
	}
	return c.key[:12] + "..."
}

// RawRequest forwards an HTTP request to the Mirabase engine using the client's BaseURL and API key.
func (c *Client) RawRequest(ctx context.Context, method, pathAndQuery string, body []byte, contentType string) (int, string, []byte, error) {
	if c == nil {
		return 0, "", nil, fmt.Errorf("client is not configured")
	}
	if !strings.HasPrefix(pathAndQuery, "/") {
		pathAndQuery = "/" + pathAndQuery
	}
	target := strings.TrimRight(c.BaseURL, "/") + pathAndQuery
	var rdr io.Reader
	if len(body) > 0 {
		rdr = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, target, rdr)
	if err != nil {
		return 0, "", nil, err
	}
	req.Header.Set("User-Agent", "mirabase-cli/"+Version)
	if c.key != "" {
		req.Header.Set("Authorization", "Bearer "+c.key)
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return 0, "", nil, err
	}
	defer resp.Body.Close()
	respBody, err := io.ReadAll(io.LimitReader(resp.Body, 16*1024*1024))
	if err != nil {
		return resp.StatusCode, resp.Header.Get("Content-Type"), nil, err
	}
	return resp.StatusCode, resp.Header.Get("Content-Type"), respBody, nil
}
