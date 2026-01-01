package main

import (
	"errors"
	"io/fs"
	"os"
	"regexp"
	"strings"
	"testing"
)

// The released binary is statically linked, so every module in go.mod, indirect ones included, must appear in
// THIRD_PARTY_LICENSES with its name, version and full license text, and have a line in NOTICE. This test fails when a
// dependency is added or upgraded: follow the instructions at the top of THIRD_PARTY_LICENSES.
func TestThirdPartyLicensesCoverGoMod(t *testing.T) {
	gomod, err := os.ReadFile("../../go.mod")
	if errors.Is(err, fs.ErrNotExist) {
		// The acceptance run copies only the compiled test binary into a container; the module sources are not there.
		t.Skip("go.mod not found: the test binary runs outside the module")
	}
	if err != nil {
		t.Fatal(err)
	}
	licenses, err := os.ReadFile("../../THIRD_PARTY_LICENSES")
	if err != nil {
		t.Fatal(err)
	}
	notice, err := os.ReadFile("../../NOTICE")
	if err != nil {
		t.Fatal(err)
	}
	require := regexp.MustCompile(`(?m)^\s*(?:require\s+)?([a-z0-9.\-]+\.[a-z]+/\S+)\s+(v\S+)`)
	modules := require.FindAllStringSubmatch(string(gomod), -1)
	if len(modules) == 0 {
		t.Fatal("no modules found in go.mod")
	}
	for _, module := range modules {
		path, version := module[1], module[2]
		if !strings.Contains(string(licenses), "\n"+path+" "+version+"\n") {
			t.Errorf("THIRD_PARTY_LICENSES has no section for %s %s", path, version)
		}
		if !strings.Contains(string(notice), "- "+path+",") {
			t.Errorf("NOTICE does not list %s", path)
		}
	}
}
