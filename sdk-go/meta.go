package mirabase

import (
	"net/http"
	"strconv"
)

// ResponseMeta is what the response headers said about a request. Every result has one in its Meta field;
// [WithResponseHook] sees one for every response, including each page of a list.
type ResponseMeta struct {
	// Operation is the API operation, such as `Retrieval_search`.
	Operation string
	// Status is the HTTP status.
	Status int
	// RequestID identifies the request (X-Request-Id); quote it when you report a problem.
	RequestID string
	// RateLimit is the request-rate bucket this request drew from; nil when the response carried none.
	RateLimit *RateLimit
	// Tokens is what the request cost in prepaid tokens; nil on deployments or accounts without prepaid tokens and
	// on operations that do not charge.
	Tokens *TokenUsage
	// Header is the full response header.
	Header http.Header
}

// RateLimit is the state of the bucket a request drew from (RateLimit-* headers). Enforced per server process:
// treat it as a guide, not an exact allowance.
type RateLimit struct {
	// Limit is requests per minute, also the bucket capacity.
	Limit int
	// Remaining is how many requests are available right now.
	Remaining int
	// ResetSeconds is the number of seconds until the bucket is full again.
	ResetSeconds int
}

// TokenUsage is the prepaid-token accounting of one request (Mirabase-Tokens-* headers). The same names as
// `tokens` in the TypeScript and Python SDKs' response metadata.
type TokenUsage struct {
	// Charged is final: what this request was charged.
	Charged int64
	// Reserved is held for model calls that settle after the response; the ledger has the final amount.
	Reserved int64
	// Remaining is the account's spendable tokens after this request's charge or hold; nil when not sent.
	Remaining *int64
}

func metaFrom(op *operation, resp *http.Response) ResponseMeta {
	h := resp.Header
	meta := ResponseMeta{Operation: op.id, Status: resp.StatusCode, RequestID: h.Get("X-Request-Id"), Header: h}
	limit, okL := headerInt(h, "RateLimit-Limit")
	remaining, okR := headerInt(h, "RateLimit-Remaining")
	reset, okS := headerInt(h, "RateLimit-Reset")
	if okL || okR || okS {
		meta.RateLimit = &RateLimit{Limit: int(limit), Remaining: int(remaining), ResetSeconds: int(reset)}
	}
	charged, okC := headerInt(h, "Mirabase-Tokens-Charged")
	reserved, okV := headerInt(h, "Mirabase-Tokens-Reserved")
	left, okT := headerInt(h, "Mirabase-Tokens-Remaining")
	if okC || okV || okT {
		meta.Tokens = &TokenUsage{Charged: charged, Reserved: reserved}
		if okT {
			meta.Tokens.Remaining = &left
		}
	}
	return meta
}

func headerInt(h http.Header, name string) (int64, bool) {
	v := h.Get(name)
	if v == "" {
		return 0, false
	}
	n, err := strconv.ParseInt(v, 10, 64)
	return n, err == nil
}
