package mirabase

import (
	"context"
	"iter"
)

// Page is one page of a list.
type Page[T any] struct {
	Data []T `json:"data"`
	// NextCursor is empty on the last page.
	NextCursor string `json:"next_cursor,omitempty"`

	Meta ResponseMeta `json:"-"`
}

// Pager walks a list page by page, fetching each page when it is needed. Nothing is sent until you iterate.
//
//	for memory, err := range mb.Memories.List(nil).All(ctx) {
//		if err != nil { return err }
//		fmt.Println(memory.Text)
//	}
type Pager[T any] struct {
	fetch func(ctx context.Context, cursor string) (*Page[T], error)
	start string
}

// From returns a pager that starts at cursor, the NextCursor of a page read earlier, so a long walk can be
// checkpointed and resumed in another process. An empty cursor starts at the beginning.
//
//	page, _ := next(pages)             // keep page.NextCursor somewhere durable
//	for item, err := range mb.Entries.List(nil).From(saved).All(ctx) { ... }
func (p *Pager[T]) From(cursor string) *Pager[T] {
	resumed := *p
	resumed.start = cursor
	return &resumed
}

func newPager[T any](fetch func(ctx context.Context, cursor string) (*Page[T], error)) *Pager[T] {
	return &Pager[T]{fetch: fetch}
}

// Pages yields every page in order. After an error it stops.
func (p *Pager[T]) Pages(ctx context.Context) iter.Seq2[*Page[T], error] {
	return func(yield func(*Page[T], error) bool) {
		cursor := p.start
		seen := map[string]bool{}
		for {
			page, err := p.fetch(ctx, cursor)
			if err != nil {
				yield(nil, err)
				return
			}
			if !yield(page, nil) {
				return
			}
			cursor = page.NextCursor
			if cursor == "" {
				return
			}
			// A cursor the list already gave would read the same pages again, forever.
			if seen[cursor] {
				yield(nil, configError(CodeCursorRepeated, "The list returned a next_cursor it had already returned; stopped instead of reading the same pages again.", ""))
				return
			}
			seen[cursor] = true
		}
	}
}

// All yields every item across pages. After an error it yields the error once (with a zero item) and stops.
func (p *Pager[T]) All(ctx context.Context) iter.Seq2[T, error] {
	return func(yield func(T, error) bool) {
		for page, err := range p.Pages(ctx) {
			if err != nil {
				var zero T
				yield(zero, err)
				return
			}
			for _, item := range page.Data {
				if !yield(item, nil) {
					return
				}
			}
		}
	}
}

// Take returns the first n items, fetching no more pages than that takes. A list's Limit param is the page size,
// not a total: this is how to ask for a total.
func (p *Pager[T]) Take(ctx context.Context, n int) ([]T, error) {
	items := []T{}
	if n <= 0 {
		return items, nil
	}
	for item, err := range p.All(ctx) {
		if err != nil {
			return items, err
		}
		items = append(items, item)
		if len(items) == n {
			break
		}
	}
	return items, nil
}

// Collect returns every item. Prefer All or Take for lists that can be long.
func (p *Pager[T]) Collect(ctx context.Context) ([]T, error) {
	items := []T{}
	for item, err := range p.All(ctx) {
		if err != nil {
			return items, err
		}
		items = append(items, item)
	}
	return items, nil
}

// ListParams are the paging params every list takes.
type ListParams struct {
	// Limit is the page size, 1 to 100: how many items each request fetches. It is not a total.
	Limit int
}

// getPage fetches one page of a GET list.
func getPage[T any](ctx context.Context, t *transport, op *operation, pathParams map[string]string, query map[string]string, cursor string, opts []RequestOption) (*Page[T], error) {
	q := urlValues(query)
	if cursor != "" {
		q.Set("cursor", cursor)
	}
	page := &Page[T]{}
	meta, err := t.call(ctx, &request{op: op, pathParams: pathParams, query: q}, nil, page, opts)
	if err != nil {
		return nil, err
	}
	page.Meta = meta
	return page, nil
}
