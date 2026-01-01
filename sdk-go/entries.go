package mirabase

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"
	"time"
)

// EntriesService lists and reads Entries. Reach it as Client.Entries.
type EntriesService struct{ c *Client }

// EntryListParams filter Entries.
type EntryListParams struct {
	ListParams
	// Space keeps the Entries of this Space. Defaults to the pinned Space; AllSpaces lifts the pin.
	Space     string
	AllSpaces bool
	// Trashed lists the trash instead.
	Trashed bool
	// Metadata keeps the Entries whose metadata has every one of these values.
	Metadata Metadata
	// Q keeps the Entries whose title or path contains this, ignoring case (a literal match, not search).
	Q string
	// State keeps the Entries in this processing state, such as failed.
	State string
}

// List lists every Entry the key can read, or on a pinned client the Entries of its Space. params may be nil.
func (s *EntriesService) List(params *EntryListParams, opts ...RequestOption) *Pager[Entry] {
	p := EntryListParams{}
	if params != nil {
		p = *params
	}
	query := map[string]string{"limit": itoa(p.Limit), "space_id": s.c.spaceFilter(p.Space, p.AllSpaces), "q": p.Q, "state": p.State}
	if p.Trashed {
		query["trashed"] = "true"
	}
	if len(p.Metadata) > 0 {
		data, _ := json.Marshal(p.Metadata)
		query["metadata"] = string(data)
	}
	return newPager(func(ctx context.Context, cursor string) (*Page[Entry], error) {
		return getPage[Entry](ctx, s.c.t, opEntriesList, nil, query, cursor, opts)
	})
}

// Get reads one Entry by id.
func (s *EntriesService) Get(ctx context.Context, entryID string, opts ...RequestOption) (*Entry, error) {
	out := &Entry{}
	meta, err := s.c.t.call(ctx, &request{op: opEntriesRead, pathParams: map[string]string{"entry_id": entryID}}, nil, out, opts)
	if err != nil {
		return nil, err
	}
	out.Meta = meta
	return out, nil
}

// Delete moves an Entry to the trash. ifMatch may be empty; with it the delete applies only at that version.
func (s *EntriesService) Delete(ctx context.Context, entryID string, ifMatch string, opts ...RequestOption) (*FileDeletion, error) {
	r := &request{op: opEntriesDelete, pathParams: map[string]string{"entry_id": entryID}, header: http.Header{}}
	if ifMatch != "" {
		r.header.Set("If-Match", ifMatch)
	}
	out := &FileDeletion{}
	meta, err := s.c.t.call(ctx, r, nil, out, opts)
	if err != nil {
		return nil, err
	}
	out.Meta = meta
	return out, nil
}

// spaceFilter is the space_id a list call sends: none with AllSpaces, then the Space the call names, then the
// pinned Space. An unpinned client sends none, so the list covers every Space the key can read.
func (c *Client) spaceFilter(space string, all bool) string {
	if all {
		return ""
	}
	if space != "" {
		return space
	}
	return c.pinned
}

// ConversationsService stores chat history; memories are distilled from it. Reach it as Client.Conversations.
type ConversationsService struct{ c *Client }

// ConversationAddParams describe a batch of messages.
type ConversationAddParams struct {
	// SessionID is your id for the conversation; batches with the same id are one conversation. Required.
	SessionID string
	// Space defaults to the pinned Space, then the default Space.
	Space              string
	Title              string
	Metadata           Metadata
	RedactSecrets      *bool
	MemoryInstructions string
	MemoryExclude      *bool
	// WaitSeconds holds the response up to this many seconds (at most 10) while the batch is processed.
	WaitSeconds int
}

type ingestConversation struct {
	Kind               string                `json:"kind"`
	SessionID          string                `json:"session_id"`
	Messages           []ConversationMessage `json:"messages"`
	Title              string                `json:"title,omitempty"`
	Metadata           Metadata              `json:"metadata,omitempty"`
	RedactSecrets      *bool                 `json:"redact_secrets,omitempty"`
	MemoryInstructions string                `json:"memory_instructions,omitempty"`
	MemoryExclude      *bool                 `json:"memory_exclude,omitempty"`
}

// Add stores a batch of chat messages as one Entry; memories are distilled from it afterwards. Sending the same
// batch twice from two processes makes two Entries: pass [WithIdempotencyKey] when you retry across processes.
func (s *ConversationsService) Add(ctx context.Context, messages []ConversationMessage, params ConversationAddParams, opts ...RequestOption) (*IngestReceipt, error) {
	if params.SessionID == "" {
		return nil, configError("missing_session_id", "ConversationAddParams.SessionID is required.", "fix_request")
	}
	spaceID, err := s.c.spaceID(ctx, params.Space)
	if err != nil {
		return nil, err
	}
	body := ingestConversation{
		Kind: "conversation", SessionID: params.SessionID, Messages: messages, Title: params.Title,
		Metadata: params.Metadata, RedactSecrets: params.RedactSecrets, MemoryInstructions: params.MemoryInstructions,
		MemoryExclude: params.MemoryExclude,
	}
	if body.Messages == nil {
		body.Messages = []ConversationMessage{}
	}
	r := &request{op: opIngest, pathParams: map[string]string{"space_id": spaceID}, header: http.Header{}}
	if params.WaitSeconds > 0 {
		r.header.Set("Prefer", "wait="+strconv.Itoa(params.WaitSeconds))
	}
	out := &IngestReceipt{}
	meta, err := s.c.t.call(ctx, r, body, out, opts)
	if err != nil {
		return nil, err
	}
	out.Meta = meta
	return out, nil
}

func formatTime(t *time.Time) string {
	if t == nil || t.IsZero() {
		return ""
	}
	return t.UTC().Format(time.RFC3339Nano)
}
