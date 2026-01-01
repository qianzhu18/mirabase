package api

import (
	"context"
	"io"
	"net/http"
	"net/url"
	"strconv"
)

// CreateBranch creates a branch.
func (c *Client) CreateBranch(ctx context.Context, space string, in CreateBranchRequest, idem string) (*Branch, error) {
	var out Branch
	err := c.json(ctx, http.MethodPost, spacePath(space)+"/branches", nil, idem, in, &out)
	return &out, err
}

// ListBranches lists the branches of a Space.
func (c *Client) ListBranches(ctx context.Context, space string) ([]Branch, error) {
	return listAll[Branch](ctx, c, spacePath(space)+"/branches", nil)
}

// listAll follows a paginated list to the end.
func listAll[T any](ctx context.Context, c *Client, p string, q url.Values) ([]T, error) {
	if q == nil {
		q = url.Values{}
	}
	var all []T
	for {
		var out struct {
			Data       []T    `json:"data"`
			NextCursor string `json:"next_cursor"`
		}
		if err := c.json(ctx, http.MethodGet, p, q, "", nil, &out); err != nil {
			return nil, err
		}
		all = append(all, out.Data...)
		if out.NextCursor == "" {
			return all, nil
		}
		q.Set("cursor", out.NextCursor)
	}
}

// GetBranch returns one branch.
func (c *Client) GetBranch(ctx context.Context, space, branch string) (*Branch, error) {
	var out Branch
	err := c.json(ctx, http.MethodGet, branchPath(space, branch), nil, "", nil, &out)
	return &out, err
}

// PatchBranch renames a branch or extends its expiry.
func (c *Client) PatchBranch(ctx context.Context, space, branch string, in PatchBranchRequest) (*Branch, error) {
	var out Branch
	err := c.json(ctx, http.MethodPatch, branchPath(space, branch), nil, "", in, &out)
	return &out, err
}

// AbandonBranch abandons a branch.
func (c *Client) AbandonBranch(ctx context.Context, space, branch string) error {
	return c.json(ctx, http.MethodDelete, branchPath(space, branch), nil, "", nil, nil)
}

// CreateCheckpoint creates a checkpoint.
func (c *Client) CreateCheckpoint(ctx context.Context, space, branch, name string, git any, idem string) (*Checkpoint, error) {
	in := map[string]any{"name": name}
	if git != nil {
		in["git"] = git
	}
	var out Checkpoint
	err := c.json(ctx, http.MethodPost, branchPath(space, branch)+"/checkpoints", nil, idem, in, &out)
	return &out, err
}

// ListCheckpoints lists checkpoints, newest first.
func (c *Client) ListCheckpoints(ctx context.Context, space, branch string) ([]Checkpoint, error) {
	return listAll[Checkpoint](ctx, c, branchPath(space, branch)+"/checkpoints", nil)
}

// Rollback returns the branch to a checkpoint. The server writes no per-path events and answers 410 for older cursors;
// the workspace converges by rereading the whole tree.
func (c *Client) Rollback(ctx context.Context, space, branch, checkpoint, idem string) (*Branch, error) {
	var out Branch
	err := c.json(ctx, http.MethodPost, branchPath(space, branch)+"/rollback", nil, idem,
		map[string]string{"checkpoint_id": checkpoint}, &out)
	return &out, err
}

// Diff returns the branch's changes.
func (c *Client) Diff(ctx context.Context, space, branch, path string) ([]DiffEntry, error) {
	q := url.Values{}
	if path != "" {
		q.Set("path", path)
	}
	return listAll[DiffEntry](ctx, c, branchPath(space, branch)+"/diff", q)
}

// Merge merges the branch into main.
func (c *Client) Merge(ctx context.Context, space, branch string, in MergeRequest, idem string) (*MergeResult, error) {
	var out MergeResult
	err := c.json(ctx, http.MethodPost, branchPath(space, branch)+"/merge", nil, idem, in, &out)
	return &out, err
}

// PutObject stores an opaque checkpoint object. Its name is the sha256 of its content.
func (c *Client) PutObject(ctx context.Context, space, branch, sha string, body io.Reader, size int64) error {
	resp, err := c.do(ctx, http.MethodPut, branchPath(space, branch)+"/objects/"+sha,
		reqOpts{body: body, size: size, ctype: "application/octet-stream"})
	if err != nil {
		return err
	}
	resp.Body.Close()
	return nil
}

// HasObject reports whether the object exists, so that it is not uploaded twice.
func (c *Client) HasObject(ctx context.Context, space, branch, sha string) (bool, error) {
	resp, err := c.do(ctx, http.MethodHead, branchPath(space, branch)+"/objects/"+sha, reqOpts{})
	if err != nil {
		if StatusOf(err) == 404 {
			return false, nil
		}
		return false, err
	}
	resp.Body.Close()
	return true, nil
}

// GetObject fetches an object. The caller closes the body.
func (c *Client) GetObject(ctx context.Context, space, branch, sha string) (io.ReadCloser, int64, error) {
	resp, err := c.do(ctx, http.MethodGet, branchPath(space, branch)+"/objects/"+sha, reqOpts{})
	if err != nil {
		return nil, 0, err
	}
	n, _ := strconv.ParseInt(resp.Header.Get("Content-Length"), 10, 64)
	return resp.Body, n, nil
}
