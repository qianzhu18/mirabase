package pathkey

import "testing"

// The vectors are copied from apps/mirabase-engine/src/paths/normalize.test.ts. The server persists name_key; a
// mismatch here means one file locally and a different one on the server.
func TestKeyGolden(t *testing.T) {
	for _, c := range [][2]string{
		{"README.md", "readme.md"},
		{"Ｒｅａｄｍｅ", "readme"},
		{"Straße", "strasse"},
		{"STRAẞE", "strasse"},
		{"ΣΑΣ", "σασ"},
		{"ςασ", "σασ"},
		{"İ", "i\u0307"},
		{"ı", "ı"},
		{"\u212a", "k"},
		{"\u212b", "å"},
		{"ﬁle", "file"},
		{"cafe\u0301", "café"},
		{"\u1112\u1161\u11ab", "한"},
		{"ﾃｽﾄ", "テスト"},
		{"\uf900", "\u8c48"},
		{"①", "1"},
		{"项目文档", "项目文档"},
		{"📁", "📁"},
		{"❤\ufe0f", "❤"},
		{"a\u200db", "ab"},
		{"a\u200bb", "ab"},
		{"a\u00adb", "ab"},
		{"a b", "a b"},
		{".env", ".env"},
	} {
		if got := Key(c[0]); got != c[1] {
			t.Errorf("Key(%q) = %q, want %q", c[0], got, c[1])
		}
	}
}

func TestValidate(t *testing.T) {
	for _, bad := range []string{"", "a", "/a/", "//a", "/a/../b", "/./a", "/a\\b", "/a\nb", "/ a", "/a ", "/‮a", "/‍"} {
		if Validate(bad) == nil {
			t.Errorf("must reject %q", bad)
		}
	}
	for _, good := range []string{"/", "/a", "/中文/文件.md", "/.env", "/a b/c"} {
		if err := Validate(good); err != nil {
			t.Errorf("must accept %q: %v", good, err)
		}
	}
}

func TestWithinAndSplit(t *testing.T) {
	if !Within("/a/b", "/a") || Within("/ab", "/a") || !Within("/x", "/") {
		t.Error("Within is wrong")
	}
	if d, n := Split("/a/b"); d != "/a" || n != "b" {
		t.Error(d, n)
	}
	if d, n := Split("/a"); d != "/" || n != "a" {
		t.Error(d, n)
	}
}

// Display leaves ordinary names as they are and makes control characters visible.
func TestDisplay(t *testing.T) {
	for in, want := range map[string]string{
		"/笔记/会议 纪要.md":     "/笔记/会议 纪要.md",
		"/a b/c\"d'.md":    "/a b/c\"d'.md",
		"/x\x1b[31m.md":    `"/x\x1b[31m.md"`,
		"/line\nbreak":     `"/line\nbreak"`,
		"/rtl\u202egnp.md": `"/rtl\u202egnp.md"`,
		"/tab\there":       `"/tab\there"`,
	} {
		if got := Display(in); got != want {
			t.Errorf("Display(%q) = %s, want %s", in, got, want)
		}
	}
}
