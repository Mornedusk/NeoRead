package neoread

import (
	"strings"
	"testing"
)

func TestTOCEntry(t *testing.T) {
	for _, tc := range []struct{ title, leader, page string }{
		{"1 Background Material", strings.Repeat(". ", 99), "1"},
		{"1.3 Derivatives", ".." + strings.Repeat(" .", 73), "23"},
		{"Index", strings.Repeat(".", 124), "465"},
		{"Preface", "......", "ix"},
		{"Appendix", "· … · … · …", "A-1"},
	} {
		text := tc.title + " " + tc.leader + " " + tc.page
		entry := parseTOCEntry("content", text)
		if entry == nil || *entry != (TOCEntry{tc.title, tc.page}) {
			t.Errorf("%q: %+v", text, entry)
		}
		b := PDFBlock{ID: "b", Label: "content", Text: text}
		p := b.translationParagraph()
		if p.Source != tc.title || p.SourceHash != translationHash(tc.title) || newTranslation(b).SourceHash != p.SourceHash {
			t.Errorf("%+v", p)
		}
	}
	for _, text := range []string{"Intro ..... 3", "Intro ......", "Intro ...... iiiii", "Intro\n...... 1", "...... 1", "Intro ...", "x \\cdots y"} {
		if parseTOCEntry("content", text) != nil {
			t.Error(text)
		}
	}
	for _, text := range []string{"Intro ...... 1", "x ...", "x \\dots ...... 2"} {
		if parseTOCEntry("text", text) != nil {
			t.Error(text)
		}
	}
}
