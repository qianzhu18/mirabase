package mirabase

import "context"

// KeysService reads API keys. Reach it as Client.Keys. Issuing and revoking keys is left to the console.
type KeysService struct{ c *Client }

// List lists the account's API keys. params may be nil.
func (s *KeysService) List(params *ListParams, opts ...RequestOption) *Pager[APIKey] {
	limit := ""
	if params != nil {
		limit = itoa(params.Limit)
	}
	return newPager(func(ctx context.Context, cursor string) (*Page[APIKey], error) {
		return getPage[APIKey](ctx, s.c.t, opKeysList, nil, map[string]string{"limit": limit}, cursor, opts)
	})
}

// Get reads one API key.
func (s *KeysService) Get(ctx context.Context, keyID string, opts ...RequestOption) (*APIKey, error) {
	out := &APIKey{}
	meta, err := s.c.t.call(ctx, &request{op: opKeysRead, pathParams: map[string]string{"key_id": keyID}}, nil, out, opts)
	if err != nil {
		return nil, err
	}
	out.Meta = meta
	return out, nil
}

// BillingService reads prepaid tokens, on deployments that sell them. Reach it as Client.Billing.
type BillingService struct{ c *Client }

// Balance reads the account's token balance and price sheet.
func (s *BillingService) Balance(ctx context.Context, opts ...RequestOption) (*BillingBalance, error) {
	out := &BillingBalance{}
	meta, err := s.c.t.call(ctx, &request{op: opBillingBalance}, nil, out, opts)
	if err != nil {
		return nil, err
	}
	out.Meta = meta
	return out, nil
}

// Ledger lists the token movements, newest first. params may be nil.
func (s *BillingService) Ledger(params *ListParams, opts ...RequestOption) *Pager[LedgerEntry] {
	limit := ""
	if params != nil {
		limit = itoa(params.Limit)
	}
	return newPager(func(ctx context.Context, cursor string) (*Page[LedgerEntry], error) {
		return getPage[LedgerEntry](ctx, s.c.t, opBillingLedger, nil, map[string]string{"limit": limit}, cursor, opts)
	})
}

// UsageService reads usage figures and limits. Reach it as Client.Usage.
type UsageService struct{ c *Client }

// Summary reads every Space's usage figures, walking all pages, plus the account totals.
func (s *UsageService) Summary(ctx context.Context, opts ...RequestOption) (*UsageSummary, error) {
	out := &UsageSummary{Data: []UsageFigure{}}
	cursor := ""
	seen := map[string]bool{}
	for {
		page := &UsageSummary{}
		q := urlValues(map[string]string{"cursor": cursor})
		next := ""
		meta, err := s.c.t.call(ctx, &request{op: opUsage, query: q}, nil, &struct {
			*UsageSummary
			NextCursor *string `json:"next_cursor"`
		}{page, &next}, opts)
		if err != nil {
			return nil, err
		}
		out.Data = append(out.Data, page.Data...)
		if out.TenantTotals == nil {
			out.TenantTotals = page.TenantTotals
		}
		if out.Plan == "" {
			out.Plan = page.Plan
		}
		out.Meta = meta
		cursor = next
		if cursor == "" {
			return out, nil
		}
		if seen[cursor] {
			return nil, configError(CodeCursorRepeated, "The usage list returned a next_cursor it had already returned.", "")
		}
		seen[cursor] = true
	}
}

// Limits reads the limits that apply to the account.
func (s *UsageService) Limits(ctx context.Context, opts ...RequestOption) (*Limits, error) {
	out := &Limits{}
	meta, err := s.c.t.call(ctx, &request{op: opLimits}, nil, out, opts)
	if err != nil {
		return nil, err
	}
	out.Meta = meta
	return out, nil
}
