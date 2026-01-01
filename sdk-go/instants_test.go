package mirabase

import (
	"context"
	"encoding/json"
	"testing"
	"time"
)

func TestFullInstant(t *testing.T) {
	cases := map[string]string{
		"2026-11-22T10:00Z":      "2026-11-22T10:00:00Z",
		"2026-11-22t10:00z":      "2026-11-22T10:00:00Z",
		"2026-11-22T10:00-05:00": "2026-11-22T10:00:00-05:00",
		"2026-11-01T00:00+0800":  "2026-11-01T00:00:00+08:00",
		"2026-11-22T10:00:07.5Z": "2026-11-22T10:00:07.5Z",
		"next tuesday":           "next tuesday",
	}
	for in, want := range cases {
		if got := fullInstant(in); got != want {
			t.Fatalf("%q -> %q, want %q", in, got, want)
		}
	}
}

func TestDateTimesGoOutWithSeconds(t *testing.T) {
	f := newFakeServer(t)
	f.route("POST", "/v2/retrieval/search", jsonReply(200, `{"data":[],"trace_id":"t","partial":false}`))
	c, _ := newTestClient(t, f)
	whole := time.Date(2026, 11, 22, 10, 0, 0, 0, time.FixedZone("CST", 8*3600))
	filter := json.RawMessage(`{"occurred_from":"2026-11-01T00:00Z","occurred_to":"2026-11-22T10:00:30Z","metadata":{"since":"2026-11-22T10:00Z","n":12345678901234567890}}`)
	if _, err := c.Search(context.Background(), "q", &SearchParams{RetrievalParams: RetrievalParams{ReferenceTime: &whole, Filter: filter}}); err != nil {
		t.Fatal(err)
	}
	var body struct {
		ReferenceTime string `json:"reference_time"`
		Filter        struct {
			OccurredFrom string          `json:"occurred_from"`
			OccurredTo   string          `json:"occurred_to"`
			Metadata     json.RawMessage `json:"metadata"`
		} `json:"filter"`
	}
	if err := json.Unmarshal(f.to("POST", "/v2/retrieval/search")[0].Body, &body); err != nil {
		t.Fatal(err)
	}
	if body.ReferenceTime != "2026-11-22T02:00:00Z" || body.Filter.OccurredFrom != "2026-11-01T00:00:00Z" || body.Filter.OccurredTo != "2026-11-22T10:00:30Z" {
		t.Fatalf("body %+v", body)
	}
	if string(body.Filter.Metadata) != `{"n":12345678901234567890,"since":"2026-11-22T10:00Z"}` {
		t.Fatalf("metadata changed: %s", body.Filter.Metadata)
	}
}
