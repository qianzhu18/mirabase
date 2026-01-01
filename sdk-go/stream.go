package mirabase

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"iter"
	"strings"
	"sync"
	"time"
)

// answerStreamIdle is how long a streamed answer may stay silent. The service sends a comment every 15 seconds
// while it works; three missed heartbeats mean a half-open connection.
const answerStreamIdle = 45 * time.Second

// sseMaxEvent is the largest single event the parser holds. A final answer with its citations is far smaller.
const sseMaxEvent = 16 * 1024 * 1024

// AnswerEventType tells the events of a streamed answer apart.
type AnswerEventType string

const (
	// AnswerEventStart comes once, when retrieval is done and before any text.
	AnswerEventStart AnswerEventType = "start"
	// AnswerEventDelta carries the next piece of text, to append.
	AnswerEventDelta AnswerEventType = "delta"
	// AnswerEventReplace voids the text streamed so far; the final event has the answer.
	AnswerEventReplace AnswerEventType = "replace"
	// AnswerEventFinal carries the whole answer, the same object Answer returns. It is the last event.
	AnswerEventFinal AnswerEventType = "final"
)

// AnswerEvent is one event of a streamed answer. A failure is returned as an error, never as an event.
type AnswerEvent struct {
	Type AnswerEventType
	// Start is set on a start event.
	Start *AnswerStart
	// Text is the piece of a delta event.
	Text string
	// Answer is set on the final event.
	Answer *Answer
}

// AnswerStream is a streamed answer. Read it with Next and Event (like bufio.Scanner), or range over Events.
// Always Close it; closing before the final event cancels the answer on the service.
//
//	stream, err := mb.AnswerStream(ctx, "When do we ship?", nil)
//	if err != nil { return err }
//	defer stream.Close()
//	for stream.Next() {
//		if ev := stream.Event(); ev.Type == mirabase.AnswerEventDelta { fmt.Print(ev.Text) }
//	}
//	if err := stream.Err(); err != nil { return err }
//	answer := stream.Final()
type AnswerStream struct {
	res    *response
	meta   ResponseMeta
	parser sseParser
	buf    []byte
	queue  []AnswerEvent
	event  AnswerEvent
	text   strings.Builder
	final  *Answer
	err    error
	done   bool
	once   sync.Once
	ctx    context.Context
}

// AnswerStream sends the question and returns the open stream once the service has started answering. Retrieval
// errors and refusals (402, 429 after retries, 4xx) are returned here. Opening is retried with one Idempotency-Key;
// a stream that has started is not retried, and a streamed answer is charged when it completes.
func (c *Client) AnswerStream(ctx context.Context, question string, params *AnswerParams, opts ...RequestOption) (*AnswerStream, error) {
	body := c.answerBody(question, params)
	body.Stream = true
	data, err := json.Marshal(body)
	if err != nil {
		return nil, configError("invalid_request_body", "The request body could not be encoded: "+err.Error(), "fix_request")
	}
	res, err := c.t.do(ctx, &request{op: opAnswer, body: data}, opts, true)
	if err != nil {
		return nil, err
	}
	s := &AnswerStream{res: res, meta: res.meta, ctx: ctx}
	contentType := strings.ToLower(res.header.Get("Content-Type"))
	if !strings.Contains(contentType, "text/event-stream") && strings.Contains(contentType, "json") {
		// The service answered in one piece (a layer in between did not pass stream on): that is the final event.
		whole, err := io.ReadAll(io.LimitReader(res.stream, sseMaxEvent+1))
		res.release()
		if err != nil {
			return nil, s.ended(err)
		}
		if err := s.finish(whole); err != nil {
			return nil, err
		}
		s.queue = append(s.queue, AnswerEvent{Type: AnswerEventFinal, Answer: s.final})
	}
	return s, nil
}

// Meta is the response meta of the stream's headers.
func (s *AnswerStream) Meta() ResponseMeta { return s.meta }

// Text is the answer text so far. A replace event empties it and the final event sets it to the answer.
func (s *AnswerStream) Text() string { return s.text.String() }

// Final is the answer once the final event was read; nil before that.
func (s *AnswerStream) Final() *Answer { return s.final }

// Event is the event Next just read.
func (s *AnswerStream) Event() AnswerEvent { return s.event }

// Err is the error that stopped the stream; nil after the final event or Close.
func (s *AnswerStream) Err() error { return s.err }

// Close stops reading and closes the connection. Safe to call more than once.
func (s *AnswerStream) Close() error {
	s.once.Do(func() {
		s.done = true
		if s.res != nil && s.res.release != nil {
			s.res.release()
		}
	})
	return nil
}

// Next reads the next event; false at the end of the stream or on an error (see Err).
func (s *AnswerStream) Next() bool {
	for {
		if len(s.queue) > 0 {
			s.event, s.queue = s.queue[0], s.queue[1:]
			if s.event.Type == AnswerEventFinal {
				s.Close()
			}
			return true
		}
		if s.done || s.err != nil {
			return false
		}
		if !s.read() && len(s.queue) == 0 {
			return false
		}
	}
}

// Events ranges over the events; the error, if any, comes last. Breaking out of the loop closes the stream.
func (s *AnswerStream) Events() iter.Seq2[AnswerEvent, error] {
	return func(yield func(AnswerEvent, error) bool) {
		defer s.Close()
		for s.Next() {
			if !yield(s.Event(), nil) {
				return
			}
		}
		if s.err != nil {
			yield(AnswerEvent{}, s.err)
		}
	}
}

// FinalAnswer reads the rest of the stream and returns the answer.
func (s *AnswerStream) FinalAnswer() (*Answer, error) {
	for s.Next() {
	}
	if s.err != nil {
		return nil, s.err
	}
	if s.final == nil {
		return nil, configError("stream_closed", "The answer stream was closed before its final event.", "use_answer_stream")
	}
	return s.final, nil
}

// read pulls one chunk from the connection and turns the events it completes into the queue. False when the
// stream stopped (error, end, or close).
func (s *AnswerStream) read() bool {
	if s.buf == nil {
		s.buf = make([]byte, 32*1024)
	}
	n, err := s.res.stream.Read(s.buf)
	if n > 0 {
		s.res.resetIdle()
		events, perr := s.parser.feed(s.buf[:n])
		if perr != nil {
			s.fail(s.ended(perr))
			return false
		}
		for _, ev := range events {
			if !s.handle(ev) {
				return false
			}
			if s.final != nil {
				return true
			}
		}
	}
	if err != nil {
		if s.done {
			return false
		}
		if s.ctx.Err() != nil {
			s.fail(s.ctx.Err())
			return false
		}
		if errors.Is(err, io.EOF) {
			s.fail(s.ended(nil))
		} else {
			s.fail(s.ended(err))
		}
		return false
	}
	return true
}

func (s *AnswerStream) handle(ev sseEvent) bool {
	data := ev.data
	if data == "" {
		data = "{}"
	}
	switch ev.name {
	case "start":
		start := &AnswerStart{}
		if err := json.Unmarshal([]byte(data), start); err != nil {
			s.fail(s.ended(err))
			return false
		}
		s.queue = append(s.queue, AnswerEvent{Type: AnswerEventStart, Start: start})
	case "delta":
		var delta struct {
			Text string `json:"text"`
		}
		if err := json.Unmarshal([]byte(data), &delta); err != nil {
			s.fail(s.ended(err))
			return false
		}
		s.text.WriteString(delta.Text)
		s.queue = append(s.queue, AnswerEvent{Type: AnswerEventDelta, Text: delta.Text})
	case "replace":
		s.text.Reset()
		s.queue = append(s.queue, AnswerEvent{Type: AnswerEventReplace})
	case "final":
		if err := s.finish([]byte(data)); err != nil {
			s.fail(err)
			return false
		}
		s.queue = append(s.queue, AnswerEvent{Type: AnswerEventFinal, Answer: s.final})
	case "error":
		var envelope struct {
			Error struct {
				Status int `json:"status"`
			} `json:"error"`
		}
		_ = json.Unmarshal([]byte(data), &envelope)
		status := envelope.Error.Status
		if status == 0 {
			// An error event that names no status counts as a failure of the service.
			status = 500
		}
		s.fail(errorFromBody(status, []byte(data), opAnswer, s.res.header))
		return false
	}
	// Event names this version does not know are ignored: the service may add more.
	return true
}

func (s *AnswerStream) finish(data []byte) error {
	answer := &Answer{}
	if err := json.Unmarshal(data, answer); err != nil {
		return s.ended(err)
	}
	answer.Meta = s.meta
	s.final = answer
	s.text.Reset()
	s.text.WriteString(answer.Answer)
	return nil
}

func (s *AnswerStream) fail(err error) {
	if s.err == nil {
		s.err = err
	}
	s.Close()
}

func (s *AnswerStream) ended(cause error) *Error {
	t := true
	return &Error{Code: CodeStreamEnded, Message: "The answer stream ended before its final event.", Action: "wait_and_retry", Retryable: &t, Operation: opAnswer.id, RequestID: s.meta.RequestID, cause: cause}
}

type sseEvent struct {
	name string
	data string
}

// sseParser reads server-sent events from bytes that arrive in any pieces. Comment lines and the id and retry
// fields are dropped. Lines end in \n, \r\n or a lone \r.
type sseParser struct {
	held    []byte
	name    string
	hasName bool
	data    []string
	size    int
}

func (p *sseParser) feed(chunk []byte) ([]sseEvent, error) {
	var events []sseEvent
	buf := append(p.held, chunk...)
	start := 0
	for {
		rel := bytes.IndexAny(buf[start:], "\r\n")
		if rel < 0 {
			break
		}
		end := start + rel
		// A lone \r at the end may be the first half of \r\n: wait for the next piece.
		if buf[end] == '\r' && end == len(buf)-1 {
			break
		}
		line := string(buf[start:end])
		if buf[end] == '\r' && end+1 < len(buf) && buf[end+1] == '\n' {
			start = end + 2
		} else {
			start = end + 1
		}
		if line == "" {
			if p.hasName || len(p.data) > 0 {
				name := p.name
				if !p.hasName {
					name = "message"
				}
				events = append(events, sseEvent{name: name, data: strings.Join(p.data, "\n")})
			}
			p.name, p.hasName, p.data, p.size = "", false, nil, 0
			continue
		}
		if line[0] == ':' {
			continue
		}
		field, value := line, ""
		if i := strings.IndexByte(line, ':'); i >= 0 {
			field, value = line[:i], strings.TrimPrefix(line[i+1:], " ")
		}
		switch field {
		case "event":
			p.name, p.hasName = value, true
		case "data":
			p.data = append(p.data, value)
			p.size += len(value)
		}
	}
	p.held = append(p.held[:0:0], buf[start:]...)
	if len(p.held)+p.size > sseMaxEvent {
		return events, errors.New("server-sent event exceeds the size limit")
	}
	return events, nil
}
