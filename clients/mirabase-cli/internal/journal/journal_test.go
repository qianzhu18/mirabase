package journal

import (
	"os"
	"path/filepath"
	"testing"
)

func TestRecoverDropsTornTail(t *testing.T) {
	d := t.TempDir()
	j, pending, err := Open(d)
	if err != nil || len(pending) != 0 {
		t.Fatal(err, pending)
	}
	a := &Op{Kind: OpPut, Path: "/a", SHA256: "aa", Size: 1, Mode: 0o644}
	b := &Op{Kind: OpDelete, Path: "/b"}
	if err := j.Append(a); err != nil {
		t.Fatal(err)
	}
	if err := j.Append(b); err != nil {
		t.Fatal(err)
	}
	if err := j.Ack(a.Seq); err != nil {
		t.Fatal(err)
	}
	j.Close()

	// The process dies mid-write: no trailing newline and a wrong CRC.
	f, _ := os.OpenFile(filepath.Join(d, fileName), os.O_APPEND|os.O_WRONLY, 0)
	f.WriteString(`deadbeef {"k":"op","o":{"seq":99`)
	f.Close()

	j, pending, err = Open(d)
	if err != nil {
		t.Fatal(err)
	}
	defer j.Close()
	if len(pending) != 1 || pending[0].Path != "/b" {
		t.Fatalf("wrong recovered operations: %+v", pending)
	}
	c := &Op{Kind: OpPut, Path: "/c"}
	if err := j.Append(c); err != nil {
		t.Fatal(err)
	}
	if c.Seq <= b.Seq {
		t.Fatalf("sequence went backwards: %d <= %d", c.Seq, b.Seq)
	}
}

// The sequence number is part of the idempotency key: it must not restart after compaction, even when everything is
// acked.
func TestSeqSurvivesCompaction(t *testing.T) {
	d := t.TempDir()
	j, _, err := Open(d)
	if err != nil {
		t.Fatal(err)
	}
	var last uint64
	for range 5 {
		o := &Op{Kind: OpMkdir, Path: "/d"}
		if err := j.Append(o); err != nil {
			t.Fatal(err)
		}
		last = o.Seq
		if err := j.Ack(o.Seq); err != nil {
			t.Fatal(err)
		}
	}
	j.Close()
	j, pending, err := Open(d)
	if err != nil {
		t.Fatal(err)
	}
	defer j.Close()
	if len(pending) != 0 {
		t.Fatalf("nothing should be pending: %+v", pending)
	}
	o := &Op{Kind: OpMkdir, Path: "/e"}
	if err := j.Append(o); err != nil {
		t.Fatal(err)
	}
	if o.Seq <= last {
		t.Fatalf("sequence went backwards: %d <= %d", o.Seq, last)
	}
}

func TestFailMovesToReport(t *testing.T) {
	d := t.TempDir()
	j, _, err := Open(d)
	if err != nil {
		t.Fatal(err)
	}
	defer j.Close()
	o := &Op{Kind: OpPut, Path: "/x"}
	if err := j.Append(o); err != nil {
		t.Fatal(err)
	}
	if err := j.Fail(o, "403 forbidden"); err != nil {
		t.Fatal(err)
	}
	if p, _ := ReadPending(d); len(p) != 0 {
		t.Fatalf("a failed write must not be queued again: %+v", p)
	}
	fs, err := Failures(d)
	if err != nil || len(fs) != 1 || fs[0].Op.Path != "/x" || fs[0].Reason != "403 forbidden" {
		t.Fatalf("wrong failure list: %+v %v", fs, err)
	}
}
