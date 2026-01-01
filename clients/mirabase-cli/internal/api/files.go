package api

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
)

// ListTree lists the whole tree recursively and returns the changes_cursor of the first page.
func (c *Client) ListTree(ctx context.Context, space, branch string) ([]TreeNode, string, error) {
	q := branchQuery(branch)
	q.Set("recursive", "true")
	q.Set("limit", strconv.Itoa(TreePageMax))
	var all []TreeNode
	var first string
	for {
		var pg TreePage
		if err := c.json(ctx, http.MethodGet, spacePath(space)+"/tree", q, "", nil, &pg); err != nil {
			return nil, "", err
		}
		if first == "" {
			first = pg.ChangesCursor
		}
		all = append(all, pg.Data...)
		if pg.NextCursor == "" {
			return all, first, nil
		}
		q.Set("cursor", pg.NextCursor)
	}
}

// TreePageMax is the largest page the tree route accepts (the server's MAX_LIST_LIMIT). Without limit a page holds 20
// nodes, so asking for the maximum reads a large directory in a fifth of the requests.
const TreePageMax = 100

// ListDir lists main at path without a branch, following next_cursor to the end: the direct children of a directory,
// or with recursive everything below it. An empty path is the root; the path of a file returns that file. A recursive
// listing is not ordered by path.
func (c *Client) ListDir(ctx context.Context, space, path string, recursive bool) ([]TreeNode, error) {
	q := url.Values{}
	if path != "" && path != "/" {
		q.Set("path", path)
	}
	if recursive {
		q.Set("recursive", "true")
	}
	q.Set("limit", strconv.Itoa(TreePageMax))
	var all []TreeNode
	for {
		var pg TreePage
		if err := c.json(ctx, http.MethodGet, spacePath(space)+"/tree", q, "", nil, &pg); err != nil {
			return nil, err
		}
		all = append(all, pg.Data...)
		if pg.NextCursor == "" {
			return all, nil
		}
		q.Set("cursor", pg.NextCursor)
	}
}

// Limits of a window of view=text, as the server checks them (contracts/read-window.ts, CONTENT_MAX_CHARS).
const (
	TextMaxOffset = 2_000_000
	TextMaxChars  = 100_000
)

// TextView is a file of main read with view=text. Window is nil when the whole text was asked for.
type TextView struct {
	Text string
	// ETag names the version the text belongs to.
	ETag   string
	Window *ContentWindow
}

// GetFileTextWindow reads a file of main as text (view=text): the processed text of a document, or a text file's own
// content. With offset or maxChars it reads one part, counted in Unicode code points, and Window says where the part
// sits in the whole and where the next one starts; with only offset the server returns up to 16,000 characters. With
// neither it reads the whole text.
func (c *Client) GetFileTextWindow(ctx context.Context, space, path string, offset, maxChars *int) (*TextView, error) {
	q := url.Values{}
	q.Set("path", path)
	q.Set("view", "text")
	if offset != nil {
		q.Set("offset", strconv.Itoa(*offset))
	}
	if maxChars != nil {
		q.Set("max_chars", strconv.Itoa(*maxChars))
	}
	var out struct {
		VersionID string         `json:"version_id"`
		Text      string         `json:"text"`
		Window    *ContentWindow `json:"content_window"`
	}
	if err := c.json(ctx, http.MethodGet, spacePath(space)+"/files", q, "", nil, &out); err != nil {
		return nil, err
	}
	v := &TextView{Text: out.Text, Window: out.Window}
	if out.VersionID != "" {
		v.ETag = `"` + out.VersionID + `"`
	}
	return v, nil
}

// GetFileText reads the whole text of a file of main and returns it with the ETag of its version.
func (c *Client) GetFileText(ctx context.Context, space, path string) (string, string, error) {
	v, err := c.GetFileTextWindow(ctx, space, path, nil, nil)
	if err != nil {
		return "", "", err
	}
	return v.Text, v.ETag, nil
}

// StatTree returns the node at a path. For a file, the tree endpoint returns the file itself.
func (c *Client) StatTree(ctx context.Context, space, branch, path string) (*TreeNode, error) {
	q := branchQuery(branch)
	q.Set("path", path)
	var pg TreePage
	if err := c.json(ctx, http.MethodGet, spacePath(space)+"/tree", q, "", nil, &pg); err != nil {
		return nil, err
	}
	for i := range pg.Data {
		if pg.Data[i].Path == path {
			return &pg.Data[i], nil
		}
	}
	// A directory: the tree endpoint returns its children, not the directory itself.
	return &TreeNode{Path: path, Kind: "dir"}, nil
}

// TreeOp is one operation of tree/operations.
type TreeOp struct {
	Op        string `json:"op"`
	Path      string `json:"path,omitempty"`
	From      string `json:"from,omitempty"`
	To        string `json:"to,omitempty"`
	Recursive bool   `json:"recursive,omitempty"`
	Target    string `json:"target,omitempty"`
	Mode      string `json:"mode,omitempty"`
}

// TreeOps applies a batch of operations atomically.
func (c *Client) TreeOps(ctx context.Context, space, branch string, ops []TreeOp, idem string) error {
	return c.json(ctx, http.MethodPost, spacePath(space)+"/tree/operations", branchQuery(branch), idem,
		map[string]any{"operations": ops}, nil)
}

// Changes reads the change feed. wait is the long-poll duration in seconds.
func (c *Client) Changes(ctx context.Context, space, branch, cursor string, wait int) (*ChangeFeed, error) {
	q := branchQuery(branch)
	if cursor != "" {
		q.Set("cursor", cursor)
	}
	if wait > 0 {
		q.Set("wait", strconv.Itoa(wait))
	}
	var out ChangeFeed
	err := c.json(ctx, http.MethodGet, spacePath(space)+"/changes", q, "", nil, &out)
	return &out, err
}

// FileMeta is the result of a HEAD request.
type FileMeta struct {
	ETag      string
	Size      int64
	MediaType string
}

// HeadFile returns a file's metadata.
func (c *Client) HeadFile(ctx context.Context, space, branch, path string) (*FileMeta, error) {
	q := branchQuery(branch)
	q.Set("path", path)
	resp, err := c.do(ctx, http.MethodHead, spacePath(space)+"/files", reqOpts{query: q})
	if err != nil {
		return nil, err
	}
	resp.Body.Close()
	return &FileMeta{ETag: resp.Header.Get("ETag"), Size: resp.ContentLength, MediaType: resp.Header.Get("Content-Type")}, nil
}

// PutOptions controls one write.
type PutOptions struct {
	Mode      string
	MediaType string
	Idem      string
}

// PutFile writes a file of at most 16 MiB and returns the new ETag.
func (c *Client) PutFile(ctx context.Context, space, branch, path string, body io.Reader, size int64, o PutOptions) (string, error) {
	q := branchQuery(branch)
	q.Set("path", path)
	if o.Mode != "" {
		q.Set("mode", o.Mode)
	}
	ctype := o.MediaType
	if ctype == "" {
		ctype = "application/octet-stream"
	}
	resp, err := c.do(ctx, http.MethodPut, spacePath(space)+"/files", reqOpts{
		query: q, body: body, size: size, ctype: ctype,
		headers: map[string]string{"Idempotency-Key": o.Idem},
	})
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	var out struct {
		ETag      string `json:"etag"`
		VersionID string `json:"version_id"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&out)
	etag := resp.Header.Get("ETag")
	if etag == "" {
		etag = out.ETag
	}
	if etag == "" && out.VersionID != "" {
		etag = `"` + out.VersionID + `"`
	}
	return etag, nil
}

// GetOptions controls one read.
type GetOptions struct {
	Branch  string
	From    int64
	To      int64 // inclusive; 0 reads the whole file
	IfRange string
}

// GetResult is one read. When Partial is false, Body is the whole file and may already be a newer version.
type GetResult struct {
	Body    io.ReadCloser
	ETag    string
	Partial bool
	Length  int64
}

// GetFile reads a file's bytes.
func (c *Client) GetFile(ctx context.Context, space, path string, o GetOptions) (*GetResult, error) {
	q := branchQuery(o.Branch)
	q.Set("path", path)
	h := map[string]string{}
	if o.To > 0 {
		h["Range"] = fmt.Sprintf("bytes=%d-%d", o.From, o.To)
		h["If-Range"] = o.IfRange
	}
	resp, err := c.do(ctx, http.MethodGet, spacePath(space)+"/files", reqOpts{query: q, headers: h})
	if err != nil {
		return nil, err
	}
	return &GetResult{
		Body:    resp.Body,
		ETag:    resp.Header.Get("ETag"),
		Partial: resp.StatusCode == http.StatusPartialContent,
		Length:  resp.ContentLength,
	}, nil
}

// Upload is the API's DevUpload.
type Upload struct {
	ID       string `json:"id"`
	Path     string `json:"path"`
	PartSize int64  `json:"part_size"`
}

// CreateUpload starts a multipart upload.
func (c *Client) CreateUpload(ctx context.Context, space, branch, path string, size int64, mediaType, sumB64, mode, idem string) (*Upload, error) {
	in := map[string]any{"path": path, "size": size, "media_type": mediaType, "checksum_sha256": sumB64}
	q := branchQuery(branch)
	if mode != "" {
		q.Set("mode", mode)
	}
	var out Upload
	err := c.json(ctx, http.MethodPost, spacePath(space)+"/uploads", q, idem, in, &out)
	return &out, err
}

// UploadTargets is the API's DevUploadParts. Parts the server already has are not included.
type UploadTargets struct {
	Data []struct {
		PartNumber int    `json:"part_number"`
		URL        string `json:"url"`
	} `json:"data"`
	RequiredHeaders map[string]string `json:"required_headers"`
}

// UploadParts requests upload URLs for parts.
func (c *Client) UploadParts(ctx context.Context, uploadID string, parts []int) (*UploadTargets, error) {
	var out UploadTargets
	err := c.json(ctx, http.MethodPost, "/v2/uploads/"+url.PathEscape(uploadID)+"/parts", nil, "",
		map[string]any{"part_numbers": parts}, &out)
	return &out, err
}

// PutPart uploads one part to a presigned URL and returns its ETag. The request carries no API key.
func (c *Client) PutPart(ctx context.Context, target string, headers map[string]string, body io.Reader, size int64) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, target, body)
	if err != nil {
		return "", err
	}
	req.ContentLength = size
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := c.bare.Do(req)
	if err != nil {
		return "", scrub(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		return "", &Error{Status: resp.StatusCode, Code: "part_upload_failed", Message: "part upload failed"}
	}
	return resp.Header.Get("ETag"), nil
}

// CompletedPart is the API's DevCompletedPart.
type CompletedPart struct {
	PartNumber int    `json:"part_number"`
	ETag       string `json:"etag"`
}

// CompleteUpload finishes the upload and returns the new ETag.
func (c *Client) CompleteUpload(ctx context.Context, uploadID string, parts []CompletedPart) (string, error) {
	var out struct {
		ETag      string `json:"etag"`
		VersionID string `json:"version_id"`
	}
	err := c.json(ctx, http.MethodPost, "/v2/uploads/"+url.PathEscape(uploadID)+"/complete", nil, "",
		map[string]any{"parts": parts}, &out)
	if err != nil {
		return "", err
	}
	if out.ETag != "" {
		return out.ETag, nil
	}
	return `"` + out.VersionID + `"`, nil
}

// ReadMemoryView reads the read-only virtual memory file. It is a view of main and takes no branch.
func (c *Client) ReadMemoryView(ctx context.Context, space, path string) ([]byte, string, error) {
	r, err := c.GetFile(ctx, space, path, GetOptions{})
	if err != nil {
		return nil, "", err
	}
	defer r.Body.Close()
	b, err := io.ReadAll(io.LimitReader(r.Body, 16<<20))
	return b, r.ETag, err
}

// BatchPut is one text file in a batch write.
type BatchPut struct {
	Path      string
	Content   string
	MediaType string
}

// Batch write limits: 50 items, 64 KiB of UTF-8 text each, 1 MiB per request. BatchMaxBytes leaves room for JSON
// escaping.
const (
	BatchMaxItems    = 50
	BatchMaxItemSize = 64 << 10
	BatchMaxBytes    = 768 << 10
)

// BatchFiles writes up to 50 text files in one request (POST files/batch). Each item commits on its own; the result
// has one ETag or error per item, in order. The error of the request as a whole is returned separately.
func (c *Client) BatchFiles(ctx context.Context, space, branch string, puts []BatchPut, idem string) ([]string, []error, error) {
	type item struct {
		Op        string `json:"op"`
		Path      string `json:"path"`
		Content   string `json:"content"`
		MediaType string `json:"media_type,omitempty"`
	}
	items := make([]item, len(puts))
	for i, p := range puts {
		items[i] = item{Op: "put", Path: p.Path, Content: p.Content, MediaType: p.MediaType}
	}
	var out struct {
		Data []struct {
			Path   string `json:"path"`
			Status int    `json:"status"`
			Write  *struct {
				ETag string `json:"etag"`
			} `json:"write"`
			BranchWrite *struct {
				ETag      string `json:"etag"`
				VersionID string `json:"version_id"`
			} `json:"branch_write"`
			Error json.RawMessage `json:"error"`
		} `json:"data"`
	}
	if err := c.json(ctx, http.MethodPost, spacePath(space)+"/files/batch", branchQuery(branch), idem,
		map[string]any{"items": items}, &out); err != nil {
		return nil, nil, err
	}
	if len(out.Data) != len(puts) {
		return nil, nil, fmt.Errorf("batch write: %d results for %d items", len(out.Data), len(puts))
	}
	etags := make([]string, len(puts))
	errs := make([]error, len(puts))
	for i, r := range out.Data {
		switch {
		case r.Status >= 200 && r.Status < 300 && r.BranchWrite != nil:
			etags[i] = r.BranchWrite.ETag
			if etags[i] == "" && r.BranchWrite.VersionID != "" {
				etags[i] = `"` + r.BranchWrite.VersionID + `"`
			}
		case r.Status >= 200 && r.Status < 300 && r.Write != nil:
			etags[i] = r.Write.ETag
		case r.Status >= 200 && r.Status < 300:
			errs[i] = fmt.Errorf("batch write %s: status %d without a receipt", r.Path, r.Status)
		default:
			e := &Error{Status: r.Status, Raw: r.Error}
			_ = json.Unmarshal(r.Error, e)
			if e.Status == 0 {
				e.Status = r.Status
			}
			errs[i] = e
		}
	}
	return etags, errs, nil
}
