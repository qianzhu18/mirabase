package mirabase

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestRetriesRepeatableReadWithFullJitterBackoff(t *testing.T) {
	f := newFakeServer(t)
	f.queue("GET", "/v2/spaces/spc_1", apiError(503, "unavailable", "")).
		queue("GET", "/v2/spaces/spc_1", apiError(502, "bad_gateway", "")).
		route("GET", "/v2/spaces/spc_1", jsonReply(200, spaceJSON))
	c, sleeps := newTestClient(t, f)
	space, err := c.Spaces.Get(context.Background(), "spc_1")
	if err != nil {
		t.Fatal(err)
	}
	if space.ID != "spc_default" || len(f.to("GET", "/v2/spaces/spc_1")) != 3 {
		t.Fatalf("got %+v after %d requests", space.ID, len(f.requests))
	}
	if want := []time.Duration{500 * time.Millisecond, time.Second}; len(*sleeps) != 2 || (*sleeps)[0] != want[0] || (*sleeps)[1] != want[1] {
		t.Fatalf("sleeps %v, want %v", *sleeps, want)
	}
}

func TestBackoffIsCappedAndJittered(t *testing.T) {
	tr := &transport{jitter: func() float64 { return 1 }}
	if got := tr.backoff(10); got != backoffCap {
		t.Fatalf("backoff(10) = %v, want cap %v", got, backoffCap)
	}
	tr.jitter = func() float64 { return 0.25 }
	if got := tr.backoff(1); got != 250*time.Millisecond {
		t.Fatalf("backoff(1) with jitter 0.25 = %v", got)
	}
}

func TestRetryAfterIsHonouredEvenForAnswers(t *testing.T) {
	f := newFakeServer(t)
	f.queue("POST", "/v2/retrieval/answer", apiError(429, "rate_limited", `,"limit":"concurrency"`, "Retry-After", "2")).
		route("POST", "/v2/retrieval/answer", jsonReply(200, `{"status":"answered","answer":"Friday [c1]","citations":[],"evidence_count":1,"pack_id":"pk_1","partial":false,"route":{}}`))
	c, sleeps := newTestClient(t, f)
	answer, err := c.Answer(context.Background(), "When do we ship?", nil)
	if err != nil {
		t.Fatal(err)
	}
	if answer.Answer != "Friday [c1]" || len(*sleeps) != 1 || (*sleeps)[0] != 2*time.Second {
		t.Fatalf("answer %q sleeps %v", answer.Answer, *sleeps)
	}
}

func TestRetryAfterHTTPDate(t *testing.T) {
	now := time.Date(2026, 11, 22, 10, 0, 0, 0, time.UTC)
	d, ok := parseRetryAfter(now.Add(3*time.Second).Format(http.TimeFormat), now)
	if !ok || d != 3*time.Second {
		t.Fatalf("got %v %v", d, ok)
	}
	if _, ok := parseRetryAfter("soon", now); ok {
		t.Fatal("garbage parsed")
	}
	if d, ok := parseRetryAfter(" 1.5 ", now); !ok || d != 1500*time.Millisecond {
		t.Fatalf("got %v %v", d, ok)
	}
}

func TestRetryAfterBeyondTheCapIsReturned(t *testing.T) {
	f := newFakeServer(t)
	f.route("GET", "/v2/spaces/spc_1", apiError(503, "ingest_backlog", "", "Retry-After", "120"))
	c, sleeps := newTestClient(t, f)
	_, err := c.Spaces.Get(context.Background(), "spc_1")
	var apiErr *Error
	if !errors.As(err, &apiErr) || apiErr.RetryAfter != 120*time.Second || len(*sleeps) != 0 || len(f.requests) != 1 {
		t.Fatalf("err %v sleeps %v requests %d", err, *sleeps, len(f.requests))
	}
}

func TestIdempotencyKeyIsReusedAcrossRetries(t *testing.T) {
	f := newFakeServer(t).withDefaultSpace()
	f.queue("PUT", "/v2/spaces/spc_default/files", apiError(500, "internal", "")).
		route("PUT", "/v2/spaces/spc_default/files", jsonReply(201, `{"entry":{"id":"ent_1"},"version_id":"ver_1","version_created":true}`))
	c, _ := newTestClient(t, f)
	if _, err := c.Files.WriteString(context.Background(), "/a.md", "hi", nil); err != nil {
		t.Fatal(err)
	}
	writes := f.to("PUT", "/v2/spaces/spc_default/files")
	if len(writes) != 2 {
		t.Fatalf("%d writes", len(writes))
	}
	first, second := writes[0].Header.Get("Idempotency-Key"), writes[1].Header.Get("Idempotency-Key")
	if first == "" || first != second || len(first) != 36 {
		t.Fatalf("keys %q %q", first, second)
	}
	if _, err := c.Files.WriteString(context.Background(), "/a.md", "hi", nil, WithIdempotencyKey("my-key-1")); err != nil {
		t.Fatal(err)
	}
	writes = f.to("PUT", "/v2/spaces/spc_default/files")
	if got := writes[2].Header.Get("Idempotency-Key"); got != "my-key-1" {
		t.Fatalf("override not sent: %q", got)
	}
	if writes[2].Header.Get("Idempotency-Key") == first {
		t.Fatal("a new call reused the old key")
	}
}

func TestNonIdempotentCallIsNotRetriedOnServerError(t *testing.T) {
	f := newFakeServer(t)
	f.route("DELETE", "/v2/memories/mem_1", apiError(500, "internal", ""))
	c, sleeps := newTestClient(t, f)
	_, err := c.Memories.Forget(context.Background(), "mem_1")
	if !errors.Is(err, ErrServer) || len(f.requests) != 1 || len(*sleeps) != 0 {
		t.Fatalf("err %v requests %d", err, len(f.requests))
	}
	if f.requests[0].Header.Get("Idempotency-Key") != "" {
		t.Fatal("forget sent an Idempotency-Key")
	}
}

func TestRetrievalCarriesOneIdempotencyKeyPerCall(t *testing.T) {
	f := newFakeServer(t)
	paths := []string{"/v2/retrieval/search", "/v2/retrieval/context", "/v2/retrieval/answer"}
	bodies := []string{`{"data":[],"trace_id":"t","partial":false}`, `{"pack_id":"p","items":[]}`, `{"answer":"a","citations":[],"status":"answered"}`}
	for i, path := range paths {
		calls := 0
		body := bodies[i]
		f.route("POST", path, func(w http.ResponseWriter, _ *recorded) {
			calls++
			w.Header().Set("Content-Type", "application/json")
			if calls <= 2 {
				w.WriteHeader(503)
				_, _ = w.Write([]byte(`{"error":{"code":"unavailable","status":503,"message":"m","retryable":true}}`))
				return
			}
			_, _ = w.Write([]byte(body))
		})
	}
	c, _ := newTestClient(t, f)
	ctx := context.Background()
	if _, err := c.Search(ctx, "q", nil); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Context(ctx, "q", nil); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Answer(ctx, "q", nil); err != nil {
		t.Fatal(err)
	}
	for _, path := range paths {
		reqs := f.to("POST", path)
		if len(reqs) != 3 {
			t.Fatalf("%s: %d requests", path, len(reqs))
		}
		key := reqs[0].Header.Get("Idempotency-Key")
		if len(key) != 36 || reqs[1].Header.Get("Idempotency-Key") != key || reqs[2].Header.Get("Idempotency-Key") != key {
			t.Fatalf("%s: keys %q %q %q", path, key, reqs[1].Header.Get("Idempotency-Key"), reqs[2].Header.Get("Idempotency-Key"))
		}
	}
	if _, err := c.Search(ctx, "q", nil); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Answer(ctx, "q", nil, WithIdempotencyKey("job-7:answer")); err != nil {
		t.Fatal(err)
	}
	searches := f.to("POST", "/v2/retrieval/search")
	if searches[3].Header.Get("Idempotency-Key") == searches[0].Header.Get("Idempotency-Key") {
		t.Fatal("a new call reused the previous key")
	}
	answers := f.to("POST", "/v2/retrieval/answer")
	if got := answers[len(answers)-1].Header.Get("Idempotency-Key"); got != "job-7:answer" {
		t.Fatalf("caller's key: %q", got)
	}
}

func TestPaymentRequiredIsTypedAndNotRetried(t *testing.T) {
	for _, code := range []string{CodeBalanceInsufficient, CodeKeyTokenLimitReached, CodeBudgetExceeded} {
		f := newFakeServer(t)
		f.route("POST", "/v2/retrieval/answer", apiError(402, code, `,"type":"payment_required","remediation":{"action":"top_up_balance","doc_url":"https://mirabase.io/docs"}`))
		c, sleeps := newTestClient(t, f)
		_, err := c.Answer(context.Background(), "q", nil)
		var apiErr *Error
		if !errors.As(err, &apiErr) || !errors.Is(err, ErrPaymentRequired) || errors.Is(err, ErrNotFound) {
			t.Fatalf("%s: %v", code, err)
		}
		if apiErr.Code != code || apiErr.Status != 402 || apiErr.Action != "top_up_balance" || apiErr.RequestID != "req_123" || apiErr.DocURL == "" {
			t.Fatalf("%s: %+v", code, apiErr)
		}
		if len(*sleeps) != 0 || IsRetryable(err) {
			t.Fatalf("%s retried", code)
		}
		want := code + " happened [" + code + ", HTTP 402, request req_123]"
		if err.Error() != want {
			t.Fatalf("message %q, want %q", err.Error(), want)
		}
	}
}

func TestErrorWithoutJSONBodyKeepsStatusAndRequestID(t *testing.T) {
	f := newFakeServer(t)
	f.route("GET", "/v2/whoami", func(w http.ResponseWriter, _ *recorded) {
		w.Header().Set("X-Request-Id", "req_proxy")
		w.WriteHeader(401)
		_, _ = w.Write([]byte("<html>nope</html>"))
	})
	c, _ := newTestClient(t, f)
	_, err := c.Whoami(context.Background())
	var apiErr *Error
	if !errors.As(err, &apiErr) || !errors.Is(err, ErrAuthentication) || apiErr.Code != "http_401" || apiErr.RequestID != "req_proxy" {
		t.Fatalf("%v", err)
	}
	if apiErr.Message != "GET /v2/whoami failed with 401" {
		t.Fatalf("message %q", apiErr.Message)
	}
}

func TestUsageAndRateLimitHeadersOnResults(t *testing.T) {
	f := newFakeServer(t)
	f.route("POST", "/v2/retrieval/search", jsonReply(200, `{"data":[{"entry_id":"ent_1","version_id":"ver_1","title":"Plan","text":"We ship Friday","score":0.9,"citation_id":"c1","source_type":"file"}],"trace_id":"trc_1","partial":false,"usage":{"tokens_charged":12,"tokens_reserved":0}}`,
		"X-Request-Id", "req_s1", "RateLimit-Limit", "120", "RateLimit-Remaining", "119", "RateLimit-Reset", "1",
		"Mirabase-Tokens-Charged", "12", "Mirabase-Tokens-Reserved", "0", "Mirabase-Tokens-Remaining", "99988"))
	var hooked []ResponseMeta
	c, _ := newTestClient(t, f, WithResponseHook(func(m ResponseMeta) { hooked = append(hooked, m) }))
	res, err := c.Search(context.Background(), "ship", nil)
	if err != nil {
		t.Fatal(err)
	}
	m := res.Meta
	if m.RequestID != "req_s1" || m.Operation != "Retrieval_search" || m.Status != 200 {
		t.Fatalf("meta %+v", m)
	}
	if m.RateLimit == nil || m.RateLimit.Limit != 120 || m.RateLimit.Remaining != 119 || m.RateLimit.ResetSeconds != 1 {
		t.Fatalf("rate limit %+v", m.RateLimit)
	}
	if m.Tokens == nil || m.Tokens.Charged != 12 || m.Tokens.Remaining == nil || *m.Tokens.Remaining != 99988 {
		t.Fatalf("tokens %+v", m.Tokens)
	}
	if res.Usage == nil || res.Usage.TokensCharged != 12 || len(res.Data) != 1 || res.TraceID != "trc_1" {
		t.Fatalf("body %+v", res)
	}
	if len(hooked) != 1 || hooked[0].RequestID != "req_s1" {
		t.Fatalf("hook saw %+v", hooked)
	}
}

func TestNoUsageHeadersMeansNilUsage(t *testing.T) {
	f := newFakeServer(t)
	f.route("GET", "/v2/spaces/spc_1", jsonReply(200, spaceJSON))
	c, _ := newTestClient(t, f)
	space, err := c.Spaces.Get(context.Background(), "spc_1")
	if err != nil || space.Meta.Tokens != nil || space.Meta.RateLimit != nil {
		t.Fatalf("%v %+v", err, space.Meta)
	}
}

func TestTimeoutIsAConnectionErrorAndRetriedForReads(t *testing.T) {
	f := newFakeServer(t)
	release := make(chan struct{})
	t.Cleanup(func() { close(release) })
	f.route("GET", "/v2/spaces/spc_1", func(w http.ResponseWriter, _ *recorded) {
		select {
		case <-release:
		case <-time.After(2 * time.Second):
		}
	})
	c, sleeps := newTestClient(t, f, WithTimeout(50*time.Millisecond), WithMaxRetries(1))
	_, err := c.Spaces.Get(context.Background(), "spc_1")
	var apiErr *Error
	if !errors.As(err, &apiErr) || !errors.Is(err, ErrConnection) || !strings.Contains(apiErr.Message, "timed out") {
		t.Fatalf("%v", err)
	}
	if len(f.to("GET", "/v2/spaces/spc_1")) != 2 || len(*sleeps) != 1 {
		t.Fatalf("requests %d sleeps %v", len(f.to("GET", "/v2/spaces/spc_1")), *sleeps)
	}
	if strings.Contains(apiErr.Message, testKey) {
		t.Fatal("key in message")
	}
}

func TestCallerCancellationIsReturnedAsIs(t *testing.T) {
	f := newFakeServer(t)
	f.route("GET", "/v2/spaces/spc_1", func(w http.ResponseWriter, _ *recorded) { time.Sleep(200 * time.Millisecond) })
	c, _ := newTestClient(t, f)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	_, err := c.Spaces.Get(ctx, "spc_1")
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("%v", err)
	}
}

func TestRequestHeaders(t *testing.T) {
	f := newFakeServer(t)
	f.route("GET", "/v2/whoami", jsonReply(200, `{"tenant_id":"ten_1","principal":{"id":"prn_1","kind":"agent","roles":[],"capabilities":[]},"effective_capabilities":["knowledge:read"]}`))
	c, _ := newTestClient(t, f, WithUserAgent("my-agent/1.0"))
	who, err := c.Whoami(context.Background(), WithHeader("Authorization", "Bearer stolen"), WithHeader("X-Trace", "1"))
	if err != nil || who.TenantID != "ten_1" {
		t.Fatal(err)
	}
	h := f.requests[0].Header
	if h.Get("Authorization") != "Bearer "+testKey || h.Get("User-Agent") != "mirabase-go/"+Version+" my-agent/1.0" || h.Get("X-Trace") != "1" || h.Get("Accept") != "application/json" {
		t.Fatalf("headers %v", h)
	}
}

func TestPathParametersAreEncodedLikeEncodeURIComponent(t *testing.T) {
	got, err := expandPath("/v2/spaces/{space_id}", map[string]string{"space_id": "ext:user 42/x"})
	if err != nil || got != "/v2/spaces/ext%3Auser%2042%2Fx" {
		t.Fatalf("%q %v", got, err)
	}
	if _, err := expandPath("/v2/spaces/{space_id}", nil); !errors.Is(err, ErrConfig) {
		t.Fatalf("missing param: %v", err)
	}
}

func TestPaymentRequiredIsNotRetriedEvenWhenMarkedRetryable(t *testing.T) {
	f := newFakeServer(t)
	f.route("POST", "/v2/retrieval/search", jsonReply(402, `{"error":{"code":"budget_exceeded","status":402,"message":"m","retryable":true}}`))
	c, sleeps := newTestClient(t, f)
	_, err := c.Search(context.Background(), "q", nil)
	if !errors.Is(err, ErrPaymentRequired) {
		t.Fatalf("err = %v", err)
	}
	if len(*sleeps) != 0 {
		t.Fatalf("a 402 was retried: %v", *sleeps)
	}
}

func TestContextItemFlagsAreObjects(t *testing.T) {
	f := newFakeServer(t)
	f.route("POST", "/v2/retrieval/context", func(w http.ResponseWriter, _ *recorded) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"pack_id":"p","items":[{"entry_id":"ent_a","version_id":"ver_a","title":"a","text":"t","citation_id":"c1","source":"knowledge",` +
			`"flags":[{"type":"stale"},{"type":"conflict","citation_id":"c2"},{"type":"agent_written","grant_id":"g1"},{"type":"duplicate","duplicate_of":["ent_b","ent_c"]}]}]}`))
	})
	c, _ := newTestClient(t, f)
	pack, err := c.Context(context.Background(), "q", nil)
	if err != nil {
		t.Fatal(err)
	}
	flags := pack.Items[0].Flags
	if len(flags) != 4 || flags[0].Type != "stale" || flags[1].CitationID != "c2" || flags[2].GrantID != "g1" ||
		flags[3].Type != "duplicate" || len(flags[3].DuplicateOf) != 2 || flags[3].DuplicateOf[1] != "ent_c" {
		t.Fatalf("flags: %+v", flags)
	}
}
