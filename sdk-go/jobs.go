package mirabase

import (
	"context"
	"encoding/json"
	"fmt"
	"time"
)

// Job is a processing job (from a write or an ingest), a tree job (`tjb_`: tree operations, merges, exports,
// imports) or a dream run. Fields the SDK does not model one by one are kept as raw JSON.
type Job struct {
	ID        string `json:"id"`
	Kind      string `json:"kind"`
	Status    string `json:"status"`
	Stage     string `json:"stage"`
	EntryID   string `json:"entry_id,omitempty"`
	VersionID string `json:"version_id,omitempty"`
	SpaceID   string `json:"space_id,omitempty"`
	// Error is set on a failed job.
	Error     *FieldError     `json:"error,omitempty"`
	Progress  json.RawMessage `json:"progress,omitempty"`
	Result    json.RawMessage `json:"result,omitempty"`
	Memory    json.RawMessage `json:"memory,omitempty"`
	Queue     json.RawMessage `json:"queue,omitempty"`
	CreatedAt string          `json:"created_at"`
	UpdatedAt string          `json:"updated_at"`

	Meta ResponseMeta `json:"-"`
}

// Settled reports whether the job is done: succeeded, failed or cancelled.
func (j *Job) Settled() bool {
	return j.Status == "succeeded" || j.Status == "failed" || j.Status == "cancelled"
}

// JobsService reads jobs. Reach it as Client.Jobs.
type JobsService struct{ c *Client }

// Get reads one job.
func (s *JobsService) Get(ctx context.Context, jobID string, opts ...RequestOption) (*Job, error) {
	out := &Job{}
	meta, err := s.c.t.call(ctx, &request{op: opJobsRead, pathParams: map[string]string{"job_id": jobID}}, nil, out, opts)
	if err != nil {
		return nil, err
	}
	out.Meta = meta
	return out, nil
}

// JobWaitParams adjust Wait. The zero value waits up to 5 minutes, polling every second and backing off to 5 s.
type JobWaitParams struct {
	Timeout      time.Duration
	PollInterval time.Duration
}

// CodeWaitTimeout is the code of the error Wait returns when the job is still running at the deadline.
const CodeWaitTimeout = "wait_timeout"

// Wait polls a job until it is succeeded, failed or cancelled, and returns it. A failed job is returned, not an
// error: read job.Error. A processing job is succeeded only once its version is indexed, so the content is
// searchable when Wait returns. At the deadline it returns an *Error with code wait_timeout; the job keeps running.
// The context's own deadline or cancellation also ends the wait.
func (s *JobsService) Wait(ctx context.Context, jobID string, params *JobWaitParams, opts ...RequestOption) (*Job, error) {
	timeout, delay := 5*time.Minute, time.Second
	if params != nil && params.Timeout > 0 {
		timeout = params.Timeout
	}
	if params != nil && params.PollInterval > 0 {
		delay = params.PollInterval
	}
	deadline := time.Now().Add(timeout)
	for {
		job, err := s.Get(ctx, jobID, opts...)
		if err != nil {
			return nil, err
		}
		if job.Settled() {
			return job, nil
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			retryable := true
			return nil, &Error{
				Code:      CodeWaitTimeout,
				Message:   fmt.Sprintf("Job %s is still %s after %s", jobID, job.Status, timeout),
				Action:    "wait_and_retry",
				Retryable: &retryable,
				JobID:     jobID,
				Operation: opJobsRead.id,
			}
		}
		if err := s.c.t.sleep(ctx, min(delay, remaining)); err != nil {
			return nil, err
		}
		delay = min(delay*3/2, 5*time.Second)
	}
}
