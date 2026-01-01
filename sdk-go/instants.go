package mirabase

import (
	"bytes"
	"encoding/json"
	"regexp"
	"strings"
)

// instantFields are the request fields the specification declares as date-times (the TypeScript SDK's tests check
// the same list against it). The SDK's own time.Time fields always go out with seconds; this list is for the raw
// JSON a caller passes, such as RetrievalParams.Filter.
var instantFields = map[string]bool{
	"expires_at": true, "occurred_at": true, "occurred_from": true, "occurred_to": true, "reference_time": true,
	"since": true, "timestamp": true, "until": true, "valid_to": true,
}

var withoutSeconds = regexp.MustCompile(`^(\d{4}-\d{2}-\d{2})[Tt ](\d{2}:\d{2})([Zz]|[+-]\d{2}:?\d{2})$`)

// fullInstant adds the seconds RFC 3339 requires and the service enforces: 2026-11-22T10:00Z becomes
// 2026-11-22T10:00:00Z, and +0800 becomes +08:00. Any other string is returned as it is.
func fullInstant(value string) string {
	m := withoutSeconds.FindStringSubmatch(value)
	if m == nil {
		return value
	}
	zone := m[3]
	switch {
	case zone == "Z" || zone == "z":
		zone = "Z"
	case !strings.Contains(zone, ":"):
		zone = zone[:3] + ":" + zone[3:]
	}
	return m[1] + "T" + m[2] + ":00" + zone
}

// withFullInstants rewrites the date-time fields of raw JSON with seconds, leaving `metadata` (the caller's data)
// and everything else as it was. JSON it cannot parse is returned unchanged, for the service to report.
func withFullInstants(raw json.RawMessage) json.RawMessage {
	if len(raw) == 0 {
		return raw
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		return raw
	}
	changed := false
	var walk func(any) any
	walk = func(node any) any {
		switch typed := node.(type) {
		case map[string]any:
			for key, item := range typed {
				if key == "metadata" {
					continue
				}
				if text, ok := item.(string); ok && instantFields[key] {
					if full := fullInstant(text); full != text {
						typed[key] = full
						changed = true
					}
					continue
				}
				typed[key] = walk(item)
			}
		case []any:
			for i, item := range typed {
				typed[i] = walk(item)
			}
		}
		return node
	}
	walk(value)
	if !changed {
		return raw
	}
	out, err := json.Marshal(value)
	if err != nil {
		return raw
	}
	return out
}
