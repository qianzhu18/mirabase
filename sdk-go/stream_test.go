package mirabase

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"
)

// sse writes each chunk and flushes it on its own, as a streamed response arrives.
func sse(chunks ...string) reply {
	return func(w http.ResponseWriter, _ *recorded) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("X-Request-Id", "req_stream")
		w.WriteHeader(200)
		fl := w.(http.Flusher)
		for _, c := range chunks {
			_, _ = w.Write([]byte(c))
			fl.Flush()
			time.Sleep(2 * time.Millisecond)
		}
	}
}

const finalJSON = `{"status":"answered","answer":"We ship on Friday [c1].","citations":[{"citation_id":"c1","entry_id":"ent_1","version_id":"ver_1","title":"Plan","source":"files","text":"We ship on Friday.","path":"/notes/plan.md"}],"evidence_count":1,"pack_id":"pk_1","partial":false,"route":{}}`

func TestAnswerStreamEvents(t *testing.T) {
	f := newFakeServer(t)
	f.route("POST", "/v2/retrieval/answer", sse(
		": heartbeat\n\n",
		"event: start\ndata: {\"request_id\":\"req_stream\",\"pack_id\":\"pk_1\",\"evidence_count\":1,\"partial\":false}\n\n",
		"event: delta\r\ndata: {\"text\":\"We ship\"}\r\n\r\n",
		"event: delta\rdata: {\"text\":\" Thurs\"}\r",
		"\r",
		"event: replace\ndata: {}\n\n",
		"event: mystery\ndata: {}\n\n",
		"event: delta\ndata: {\"te", "xt\":\"We ship on Friday\"}\n\n",
		"event: final\ndata: "+finalJSON+"\n\n",
	))
	c, _ := newTestClient(t, f)
	stream, err := c.AnswerStream(context.Background(), "When do we ship?", &AnswerParams{History: []AnswerTurn{{Role: "user", Content: "hi"}}})
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Close()
	var types []string
	var deltas []string
	for stream.Next() {
		ev := stream.Event()
		types = append(types, string(ev.Type))
		if ev.Type == AnswerEventDelta {
			deltas = append(deltas, ev.Text)
		}
		if ev.Type == AnswerEventStart && ev.Start.PackID != "pk_1" {
			t.Fatalf("start %+v", ev.Start)
		}
		if ev.Type == AnswerEventReplace && stream.Text() != "" {
			t.Fatal("replace did not empty the text")
		}
	}
	if err := stream.Err(); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(types, ","); got != "start,delta,delta,replace,delta,final" {
		t.Fatalf("events %s", got)
	}
	if strings.Join(deltas, "|") != "We ship| Thurs|We ship on Friday" {
		t.Fatalf("deltas %q", deltas)
	}
	final := stream.Final()
	if final == nil || final.Citations[0].Path != "/notes/plan.md" || stream.Text() != "We ship on Friday [c1]." || final.Meta.RequestID != "req_stream" {
		t.Fatalf("final %+v text %q", final, stream.Text())
	}
	req := f.requests[0]
	if req.Header.Get("Accept") != "text/event-stream" || !strings.Contains(string(req.Body), `"stream":true`) || !strings.Contains(string(req.Body), `"history":[{"role":"user","content":"hi"}]`) {
		t.Fatalf("request %v %s", req.Header, req.Body)
	}
}

func TestAnswerStreamErrorEvent(t *testing.T) {
	f := newFakeServer(t)
	f.route("POST", "/v2/retrieval/answer", sse(
		"event: start\ndata: {\"request_id\":\"r\",\"pack_id\":\"pk\",\"evidence_count\":0,\"partial\":false}\n\n",
		"event: delta\ndata: {\"text\":\"partial\"}\n\nevent: error\ndata: {\"error\":{\"code\":\"budget_exceeded\",\"status\":402,\"message\":\"budget\",\"request_id\":\"r\",\"retryable\":false}}\n\n",
	))
	c, _ := newTestClient(t, f)
	stream, err := c.AnswerStream(context.Background(), "q", nil)
	if err != nil {
		t.Fatal(err)
	}
	var events []AnswerEventType
	var last error
	for ev, err := range stream.Events() {
		if err != nil {
			last = err
			break
		}
		events = append(events, ev.Type)
	}
	var apiErr *Error
	if !errors.As(last, &apiErr) || apiErr.Code != CodeBudgetExceeded || !errors.Is(last, ErrPaymentRequired) {
		t.Fatalf("%v", last)
	}
	if len(events) != 2 {
		t.Fatalf("events before the error %v", events)
	}
	if _, err := stream.FinalAnswer(); err == nil {
		t.Fatal("final answer after an error")
	}
}

func TestAnswerStreamErrorEventWithoutStatusIsServerError(t *testing.T) {
	f := newFakeServer(t)
	f.route("POST", "/v2/retrieval/answer", sse("event: error\ndata: {\"error\":{\"code\":\"model_failed\",\"message\":\"boom\"}}\n\n"))
	c, _ := newTestClient(t, f)
	stream, err := c.AnswerStream(context.Background(), "q", nil)
	if err != nil {
		t.Fatal(err)
	}
	_, err = stream.FinalAnswer()
	if !errors.Is(err, ErrServer) {
		t.Fatalf("%v", err)
	}
}

func TestAnswerStreamThatEndsEarly(t *testing.T) {
	f := newFakeServer(t)
	f.route("POST", "/v2/retrieval/answer", sse("event: delta\ndata: {\"text\":\"half\"}\n\n"))
	c, _ := newTestClient(t, f)
	stream, err := c.AnswerStream(context.Background(), "q", nil)
	if err != nil {
		t.Fatal(err)
	}
	_, err = stream.FinalAnswer()
	var apiErr *Error
	if !errors.As(err, &apiErr) || apiErr.Code != CodeStreamEnded || stream.Text() != "half" || !errors.Is(err, ErrConnection) || errors.Is(err, ErrConfig) {
		t.Fatalf("%v %q", err, stream.Text())
	}
}

func TestAnswerStreamRefusedBeforeStarting(t *testing.T) {
	f := newFakeServer(t)
	f.route("POST", "/v2/retrieval/answer", apiError(402, CodeBalanceInsufficient, ""))
	c, _ := newTestClient(t, f)
	if _, err := c.AnswerStream(context.Background(), "q", nil); !errors.Is(err, ErrPaymentRequired) {
		t.Fatalf("%v", err)
	}
}

func TestAnswerStreamJSONFallback(t *testing.T) {
	f := newFakeServer(t)
	f.route("POST", "/v2/retrieval/answer", jsonReply(200, finalJSON))
	c, _ := newTestClient(t, f)
	stream, err := c.AnswerStream(context.Background(), "q", nil)
	if err != nil {
		t.Fatal(err)
	}
	answer, err := stream.FinalAnswer()
	if err != nil || answer.PackID != "pk_1" || stream.Text() != answer.Answer {
		t.Fatalf("%v %+v", err, answer)
	}
}

func TestAnswerStreamIdleTimeout(t *testing.T) {
	f := newFakeServer(t)
	f.route("POST", "/v2/retrieval/answer", func(w http.ResponseWriter, _ *recorded) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(200)
		w.(http.Flusher).Flush()
		time.Sleep(500 * time.Millisecond)
	})
	c, _ := newTestClient(t, f, withStreamIdle(50*time.Millisecond))
	stream, err := c.AnswerStream(context.Background(), "q", nil)
	if err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	_, err = stream.FinalAnswer()
	var apiErr *Error
	if !errors.As(err, &apiErr) || apiErr.Code != CodeStreamEnded || time.Since(start) > 400*time.Millisecond {
		t.Fatalf("%v after %v", err, time.Since(start))
	}
}

func TestAnswerStreamCloseStopsReading(t *testing.T) {
	f := newFakeServer(t)
	f.route("POST", "/v2/retrieval/answer", sse("event: delta\ndata: {\"text\":\"a\"}\n\n", "event: delta\ndata: {\"text\":\"b\"}\n\n"))
	c, _ := newTestClient(t, f)
	stream, err := c.AnswerStream(context.Background(), "q", nil)
	if err != nil {
		t.Fatal(err)
	}
	if !stream.Next() {
		t.Fatal(stream.Err())
	}
	stream.Close()
	stream.Close()
	if stream.Next() || stream.Err() != nil {
		t.Fatalf("after close: %v", stream.Err())
	}
}

func TestSSEParserLimits(t *testing.T) {
	var p sseParser
	if _, err := p.feed([]byte("data: " + strings.Repeat("x", sseMaxEvent+1))); err == nil {
		t.Fatal("unbounded line accepted")
	}
	var q sseParser
	events, err := q.feed([]byte("data: a\ndata: b\n\n"))
	if err != nil || len(events) != 1 || events[0].name != "message" || events[0].data != "a\nb" {
		t.Fatalf("%v %+v", err, events)
	}
}

func TestAnswerStreamOpensWithOneKeyOnEveryRetry(t *testing.T) {
	f := newFakeServer(t)
	calls := 0
	f.route("POST", "/v2/retrieval/answer", func(w http.ResponseWriter, _ *recorded) {
		calls++
		if calls == 1 {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(503)
			_, _ = w.Write([]byte(`{"error":{"code":"unavailable","status":503,"message":"m","retryable":true}}`))
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte("event: final\ndata: {\"answer\":\"a\",\"citations\":[],\"status\":\"answered\"}\n\n"))
	})
	c, _ := newTestClient(t, f)
	stream, err := c.AnswerStream(context.Background(), "q", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Close()
	for stream.Next() {
	}
	if err := stream.Err(); err != nil {
		t.Fatal(err)
	}
	reqs := f.to("POST", "/v2/retrieval/answer")
	if len(reqs) != 2 || reqs[0].Header.Get("Idempotency-Key") == "" || reqs[0].Header.Get("Idempotency-Key") != reqs[1].Header.Get("Idempotency-Key") {
		t.Fatalf("requests %d, keys %q %q", len(reqs), reqs[0].Header.Get("Idempotency-Key"), reqs[len(reqs)-1].Header.Get("Idempotency-Key"))
	}
}
