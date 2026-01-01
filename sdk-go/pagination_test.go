package mirabase

import (
	"context"
	"errors"
	"testing"
)

func memoryPage(ids []string, next string) reply {
	body := `{"data":[`
	for i, id := range ids {
		if i > 0 {
			body += ","
		}
		body += `{"id":"` + id + `","scope":"project","kind":"preference","status":"confirmed","text":"t ` + id + `","pinned":false,"created_at":"2026-11-01T00:00:00Z","updated_at":"2026-11-01T00:00:00Z"}`
	}
	body += `]`
	if next != "" {
		body += `,"next_cursor":"` + next + `"`
	}
	return jsonReply(200, body+`}`, "X-Request-Id", "req_"+next)
}

func TestPagerWalksEveryPageOnDemand(t *testing.T) {
	f := newFakeServer(t)
	f.queue("GET", "/v2/memories", memoryPage([]string{"m1", "m2"}, "c2")).
		queue("GET", "/v2/memories", memoryPage([]string{"m3"}, "c3")).
		queue("GET", "/v2/memories", memoryPage([]string{"m4"}, ""))
	c, _ := newTestClient(t, f, WithSpace("spc_p"))
	pager := c.Memories.List(&MemoryListParams{ListParams: ListParams{Limit: 2}, Kind: "preference"})
	if len(f.requests) != 0 {
		t.Fatal("a pager sent before iterating")
	}
	var ids []string
	for m, err := range pager.All(context.Background()) {
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, m.ID)
	}
	if len(ids) != 4 || ids[3] != "m4" {
		t.Fatalf("ids %v", ids)
	}
	reqs := f.to("GET", "/v2/memories")
	if len(reqs) != 3 {
		t.Fatalf("%d requests", len(reqs))
	}
	q := reqs[0].Query
	if q["limit"][0] != "2" || q["kind"][0] != "preference" || q["space_id"][0] != "spc_p" || q["cursor"] != nil {
		t.Fatalf("first query %v", q)
	}
	if reqs[1].Query["cursor"][0] != "c2" || reqs[2].Query["cursor"][0] != "c3" {
		t.Fatal("cursors not followed")
	}
}

func TestTakeFetchesNoMorePagesThanNeeded(t *testing.T) {
	f := newFakeServer(t)
	f.queue("GET", "/v2/memories", memoryPage([]string{"m1", "m2"}, "c2")).
		queue("GET", "/v2/memories", memoryPage([]string{"m3", "m4"}, "c3"))
	c, _ := newTestClient(t, f)
	items, err := c.Memories.List(&MemoryListParams{AllSpaces: true}).Take(context.Background(), 3)
	if err != nil || len(items) != 3 || len(f.requests) != 2 {
		t.Fatalf("%v %d items %d requests", err, len(items), len(f.requests))
	}
	if f.requests[0].Query["space_id"] != nil {
		t.Fatal("AllSpaces sent a space_id")
	}
}

func TestPagesCarryMetaAndRepeatedCursorStops(t *testing.T) {
	f := newFakeServer(t)
	f.queue("GET", "/v2/memories", memoryPage([]string{"m1"}, "c2")).
		queue("GET", "/v2/memories", memoryPage([]string{"m2"}, "c2"))
	c, _ := newTestClient(t, f)
	var metas []string
	var last error
	for page, err := range c.Memories.List(nil).Pages(context.Background()) {
		if err != nil {
			last = err
			break
		}
		metas = append(metas, page.Meta.RequestID)
	}
	var apiErr *Error
	if !errors.As(last, &apiErr) || apiErr.Code != CodeCursorRepeated || len(metas) != 2 || metas[0] != "req_c2" {
		t.Fatalf("%v %v", last, metas)
	}
}

func TestPagerStopsOnError(t *testing.T) {
	f := newFakeServer(t)
	f.queue("GET", "/v2/api-keys", jsonReply(200, `{"data":[{"id":"key_1","principal_id":"p","name":"ci","prefix":"mb_","capabilities":[],"created_by":"p","created_at":"2026-11-01T00:00:00Z"}],"next_cursor":"c2"}`)).
		queue("GET", "/v2/api-keys", apiError(403, "insufficient_capability", ""))
	c, _ := newTestClient(t, f)
	keys, err := c.Keys.List(nil).Collect(context.Background())
	if !errors.Is(err, ErrPermission) || len(keys) != 1 {
		t.Fatalf("%v %v", err, keys)
	}
}

func TestBillingAndUsage(t *testing.T) {
	f := newFakeServer(t)
	f.route("GET", "/v2/billing/balance", jsonReply(200, `{"billing":"prepaid","plan":"standard","available_tokens":5000,"price_sheet":{}}`))
	f.queue("GET", "/v2/usage", jsonReply(200, `{"data":[{"metric":"writes","window_start":"2026-11-01T00:00:00Z","used":3,"space_id":"s1"}],"tenant_totals":[{"metric":"writes","window_start":"2026-11-01T00:00:00Z","used":5,"limit":10000}],"next_cursor":"u2","plan":"free"}`)).
		queue("GET", "/v2/usage", jsonReply(200, `{"data":[{"metric":"writes","window_start":"2026-11-01T00:00:00Z","used":2,"space_id":"s2"}]}`))
	f.route("GET", "/v2/billing/ledger", jsonReply(200, `{"data":[{"id":"led_1","kind":"debit","amount":-12,"operation":"Retrieval_answer","created_at":"2026-11-01T00:00:00Z"}]}`))
	f.route("GET", "/v2/limits", jsonReply(200, `{"data":[{"name":"requests_per_minute","value":120}],"plan":"free"}`))
	c, _ := newTestClient(t, f)
	ctx := context.Background()
	balance, err := c.Billing.Balance(ctx)
	if err != nil || balance.AvailableTokens == nil || *balance.AvailableTokens != 5000 {
		t.Fatal(err)
	}
	usage, err := c.Usage.Summary(ctx)
	if err != nil || len(usage.Data) != 2 || usage.TenantTotals[0].Used != 5 || *usage.TenantTotals[0].Limit != 10000 || usage.Plan != "free" {
		t.Fatalf("%v %+v", err, usage)
	}
	if f.to("GET", "/v2/usage")[1].Query["cursor"][0] != "u2" {
		t.Fatal("usage cursor not followed")
	}
	ledger, err := c.Billing.Ledger(nil).Collect(ctx)
	if err != nil || len(ledger) != 1 || ledger[0].Amount != -12 {
		t.Fatal(err)
	}
	limits, err := c.Usage.Limits(ctx)
	if err != nil || limits.Data[0].Value != 120 {
		t.Fatal(err)
	}
}

func TestPagerFromResumesAtACursor(t *testing.T) {
	var cursors []string
	p := newPager(func(_ context.Context, cursor string) (*Page[int], error) {
		cursors = append(cursors, cursor)
		if cursor == "c2" {
			return &Page[int]{Data: []int{3}}, nil
		}
		return &Page[int]{Data: []int{1, 2}, NextCursor: "c2"}, nil
	})
	got, err := p.From("c2").Collect(context.Background())
	if err != nil || len(got) != 1 || got[0] != 3 || len(cursors) != 1 || cursors[0] != "c2" {
		t.Fatalf("got %v %v, cursors %v", got, err, cursors)
	}
	if all, _ := p.Collect(context.Background()); len(all) != 3 {
		t.Fatalf("the original pager changed: %v", all)
	}
}
