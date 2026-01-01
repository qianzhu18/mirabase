package mirabase

import (
	"bufio"
	"os"
	"regexp"
	"strings"
	"testing"
)

type specOperation struct {
	method, path   string
	idempotencyKey bool
}

// readSpec scans the public OpenAPI document for each operation's method, path and whether it declares
// Idempotency-Key. A line scan is enough for the generator's fixed layout and keeps the module dependency-free.
func readSpec(t *testing.T) map[string]*specOperation {
	t.Helper()
	return readSpecFile(t, "../schema/tsp-output/developer/openapi.public.yaml")
}

// hostedOnlySpec is the full document, read only in the open-source repository (it has `schema/open-build.json`):
// there the public document leaves out the operations only Mirabase Cloud serves, which this SDK still covers for
// hosted users. Nil elsewhere, where every SDK operation must be in the public document.
func hostedOnlySpec(t *testing.T) map[string]*specOperation {
	t.Helper()
	if _, err := os.Stat("../schema/open-build.json"); err != nil {
		return nil
	}
	return readSpecFile(t, "../schema/tsp-output/developer/openapi.yaml")
}

func readSpecFile(t *testing.T, name string) map[string]*specOperation {
	t.Helper()
	file, err := os.Open(name)
	if err != nil {
		t.Skip("the specification is not next to this module:", err)
	}
	defer file.Close()
	pathLine := regexp.MustCompile(`^  (/\S*):$`)
	methodLine := regexp.MustCompile(`^    (get|put|post|delete|patch|head):$`)
	ops := map[string]*specOperation{}
	var path, method string
	var current *specOperation
	scanner := bufio.NewScanner(file)
	scanner.Buffer(make([]byte, 1<<20), 1<<20)
	inPaths := false
	for scanner.Scan() {
		line := scanner.Text()
		if line == "paths:" {
			inPaths = true
			continue
		}
		if inPaths && len(line) > 0 && line[0] != ' ' {
			inPaths = false
		}
		if !inPaths {
			continue
		}
		if m := pathLine.FindStringSubmatch(line); m != nil {
			path, current = m[1], nil
			continue
		}
		if m := methodLine.FindStringSubmatch(line); m != nil {
			method, current = strings.ToUpper(m[1]), nil
			continue
		}
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "operationId: ") && strings.HasPrefix(line, "      operationId") {
			current = &specOperation{method: method, path: path}
			ops[strings.TrimPrefix(trimmed, "operationId: ")] = current
			continue
		}
		if current != nil && (strings.HasPrefix(trimmed, "- $ref:") && strings.Contains(trimmed, "idempotencyKey") || trimmed == "- name: Idempotency-Key") {
			current.idempotencyKey = true
		}
	}
	if err := scanner.Err(); err != nil {
		t.Fatal(err)
	}
	return ops
}

func TestOperationsMatchTheSpecification(t *testing.T) {
	spec := readSpec(t)
	hosted := hostedOnlySpec(t)
	if len(spec) < 50 {
		t.Fatalf("read only %d operations from the specification", len(spec))
	}
	for _, op := range allOperations {
		if strings.HasPrefix(op.path, "<") {
			continue
		}
		s, ok := spec[op.id]
		if !ok && hosted != nil {
			s, ok = hosted[op.id]
		}
		if !ok {
			t.Errorf("%s is not in the specification", op.id)
			continue
		}
		if s.method != op.method || s.path != op.path || s.idempotencyKey != op.idempotencyKey {
			t.Errorf("%s: SDK %s %s idempotency=%v, specification %s %s idempotency=%v",
				op.id, op.method, op.path, op.idempotencyKey, s.method, s.path, s.idempotencyKey)
		}
	}
}
