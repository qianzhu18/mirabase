package workspace

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Conflict is a file that changed both here and on the server since the last sync. sync keeps both: the server's
// version stays at Path and the local version is moved to Copy, which is then uploaded as a new file.
type Conflict struct {
	Path string `json:"path"`
	Copy string `json:"copy"`
	At   string `json:"at"`
}

const conflictsFile = "conflicts.jsonl"

// RecordConflict keeps a conflict for the next drain report, until --ack.
func (w *Workspace) RecordConflict(path, copy string) error {
	b, _ := json.Marshal(Conflict{Path: path, Copy: copy, At: time.Now().UTC().Format(time.RFC3339)})
	if err := os.MkdirAll(w.journalDir(), 0o700); err != nil {
		return err
	}
	f, err := os.OpenFile(filepath.Join(w.journalDir(), conflictsFile), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err := f.Write(append(b, '\n')); err != nil {
		return err
	}
	return f.Sync()
}

// ReadConflicts reads the conflicts not yet acknowledged.
func ReadConflicts(stateDir string) ([]Conflict, error) {
	b, err := os.ReadFile(filepath.Join(stateDir, "journal", conflictsFile))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var out []Conflict
	for _, l := range strings.Split(string(b), "\n") {
		var c Conflict
		if l != "" && json.Unmarshal([]byte(l), &c) == nil {
			out = append(out, c)
		}
	}
	return out, nil
}

// OwnWrite reports whether etag is a version of p that this machine wrote.
func (w *Workspace) OwnWrite(p, etag string) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	rec := w.state.Own[p]
	return rec != nil && rec.has(unquote(etag))
}
