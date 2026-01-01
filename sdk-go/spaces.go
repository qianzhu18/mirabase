package mirabase

import (
	"context"
	"net/url"
)

// SpacesService manages Spaces. Reach it as Client.Spaces.
type SpacesService struct{ c *Client }

// CreateSpaceParams are the fields of a new Space.
type CreateSpaceParams struct {
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	// ExternalID is your own id for the Space, such as a user id; `ext:<id>` then names it anywhere.
	ExternalID string `json:"external_id,omitempty"`
}

// EnsureSpaceParams are used only when Ensure creates the Space.
type EnsureSpaceParams struct {
	Name        string `json:"name,omitempty"`
	Description string `json:"description,omitempty"`
}

// List lists the Spaces the key can read. params may be nil.
func (s *SpacesService) List(params *ListParams, opts ...RequestOption) *Pager[Space] {
	limit := ""
	if params != nil {
		limit = itoa(params.Limit)
	}
	return newPager(func(ctx context.Context, cursor string) (*Page[Space], error) {
		return getPage[Space](ctx, s.c.t, opSpacesList, nil, map[string]string{"limit": limit}, cursor, opts)
	})
}

// Get reads one Space by id, or `default`, or `ext:<external id>`.
func (s *SpacesService) Get(ctx context.Context, spaceID string, opts ...RequestOption) (*Space, error) {
	out := &Space{}
	meta, err := s.c.t.call(ctx, &request{op: opSpacesRead, pathParams: map[string]string{"space_id": spaceID}}, nil, out, opts)
	if err != nil {
		return nil, err
	}
	out.Meta = meta
	return out, nil
}

// Default reads the Space used when a call names none.
func (s *SpacesService) Default(ctx context.Context, opts ...RequestOption) (*Space, error) {
	id, err := s.c.spaceID(ctx, "")
	if err != nil {
		return nil, err
	}
	return s.Get(ctx, id, opts...)
}

// FindByExternalID returns the Space carrying this external id, or nil when there is none or the key cannot see it.
func (s *SpacesService) FindByExternalID(ctx context.Context, externalID string, opts ...RequestOption) (*Space, error) {
	page := &Page[Space]{}
	meta, err := s.c.t.call(ctx, &request{op: opSpacesList, query: url.Values{"external_id": {externalID}}}, nil, page, opts)
	if err != nil {
		return nil, err
	}
	if len(page.Data) == 0 {
		return nil, nil
	}
	space := page.Data[0]
	space.Meta = meta
	return &space, nil
}

// Create makes a Space. Needs knowledge:manage.
func (s *SpacesService) Create(ctx context.Context, params CreateSpaceParams, opts ...RequestOption) (*Space, error) {
	out := &Space{}
	meta, err := s.c.t.call(ctx, &request{op: opSpacesCreate}, params, out, opts)
	if err != nil {
		return nil, err
	}
	out.Meta = meta
	return out, nil
}

// Ensure returns the Space that carries your own id for it (such as your user id), creating it when there is none.
// Calling it again is safe. params may be nil. Creating needs knowledge:manage.
func (s *SpacesService) Ensure(ctx context.Context, externalID string, params *EnsureSpaceParams, opts ...RequestOption) (*Space, error) {
	r := &request{op: opSpacesEnsure, pathParams: map[string]string{"space_id": "ext:" + externalID}, repeatable: true}
	var body any
	if params != nil && (params.Name != "" || params.Description != "") {
		body = params
	}
	out := &Space{}
	meta, err := s.c.t.call(ctx, r, body, out, opts)
	if err != nil {
		return nil, err
	}
	out.Meta = meta
	return out, nil
}

// Delete deletes a Space and everything in it.
func (s *SpacesService) Delete(ctx context.Context, spaceID string, opts ...RequestOption) (*SpaceDeletion, error) {
	out := &SpaceDeletion{}
	meta, err := s.c.t.call(ctx, &request{op: opSpacesDelete, pathParams: map[string]string{"space_id": spaceID}}, nil, out, opts)
	if err != nil {
		return nil, err
	}
	out.Meta = meta
	return out, nil
}
