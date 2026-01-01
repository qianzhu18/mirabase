package mirabase

import (
	"context"
	"errors"
	"net/http"
	"testing"
	"time"
)

func TestJobsWaitPollsUntilSettled(t *testing.T) {
	f := newFakeServer(t)
	calls := 0
	f.route("GET", "/v2/jobs/job_1", func(w http.ResponseWriter, _ *recorded) {
		calls++
		status := "running"
		if calls == 3 {
			status = "succeeded"
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"job_1","kind":"processing","status":"` + status + `","stage":"index","created_at":"a","updated_at":"b"}`))
	})
	c, sleeps := newTestClient(t, f)
	job, err := c.Jobs.Wait(context.Background(), "job_1", nil)
	if err != nil || job.Status != "succeeded" || !job.Settled() || calls != 3 {
		t.Fatalf("job %+v err %v calls %d", job, err, calls)
	}
	if len(*sleeps) != 2 || (*sleeps)[0] != time.Second || (*sleeps)[1] != 1500*time.Millisecond {
		t.Fatalf("sleeps %v", *sleeps)
	}
}

func TestJobsWaitTimesOutWithAnError(t *testing.T) {
	f := newFakeServer(t)
	f.route("GET", "/v2/jobs/job_1", jsonReply(200, `{"id":"job_1","kind":"processing","status":"queued","stage":"parse","created_at":"a","updated_at":"b"}`))
	c, _ := newTestClient(t, f)
	_, err := c.Jobs.Wait(context.Background(), "job_1", &JobWaitParams{Timeout: time.Nanosecond})
	var apiErr *Error
	if !errors.As(err, &apiErr) || apiErr.Code != CodeWaitTimeout || apiErr.JobID != "job_1" {
		t.Fatalf("err %v", err)
	}
}
