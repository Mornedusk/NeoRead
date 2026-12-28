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
		{"Ch.", "......", "3"},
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
	for _, text := range []string{"Ch. ..... 3", "Intro ..... 3", "Intro ......", "Intro ...... iiiii", "Intro\n...... 1", "...... 1", "Intro ...", "x \\cdots y"} {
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

func TestTOCAttachedSpacedLeader(t *testing.T) {
	for _, tc := range []struct{ line, title, page string }{
		{"8.3 The General Case. .. . . . 268", "8.3 The General Case", "268"},
		{"The General Case. . . . 275", "The General Case", "275"},
		{"Magnetic Fields. . . . 373", "Magnetic Fields", "373"},
		{"The General Case. . . . . . 275", "The General Case", "275"},
		{"Magnetic Fields. . . . . . . . 373", "Magnetic Fields", "373"},
		{"Ch.  . . . . . . 3", "Ch.", "3"},
	} {
		if got := parseTOCEntry("content", tc.line); got == nil || *got != (TOCEntry{tc.title, tc.page}) {
			t.Errorf("%q: %+v", tc.line, got)
		}
	}
}

func TestTOCEffectiveText(t *testing.T) {
	for _, tc := range []struct {
		native, ocr, source string
		toc                 bool
	}{
		{"Functions.. . . . . 7", "", "Functions", true},
		{"Native", "Corrected ...... 3", "Corrected", true},
		{"Native ...... 3", "Corrected", "Corrected", false},
		{"Native ...... 3", "Corrected ...... 4", "Corrected", true},
	} {
		b := PDFBlock{ID: "b", Page: 1, Label: "content", Text: tc.native, OCR: true}.withOCR(TranslationBlock{Status: "complete", OCRText: tc.ocr})
		entry := b.tocEntry()
		if (entry != nil) != tc.toc || entry != nil && entry.Title != tc.source || b.Text != tc.native {
			t.Errorf("entry %+v for %+v", entry, tc)
		}
		p := b.translationParagraph()
		if p.Source != tc.source || p.SourceHash != translationHash(tc.source) || newTranslation(b).SourceHash != p.SourceHash {
			t.Errorf("%+v", p)
		}
	}
}

func TestTOCExport(t *testing.T) {
	b := PDFBlock{ID: "b", Page: 1, Label: "content", Text: "Native", ocrText: "Corrected ...... 3"}
	for target, want := range map[string]string{"第 3": "第 3 3", "索引……3": "索引 3"} {
		out, err := translationExportMarkdown("test", layoutManifest{Pages: 1, Blocks: []PDFBlock{b}}, []TranslationBlock{{BlockID: b.ID, Status: "complete", Sentences: []TranslationSentence{{Target: target}}}}, &exportSourceAssets{}, nil)
		if err != nil || !strings.Contains(out, want+"\n") {
			t.Fatalf("%v %s", err, out)
		}
	}
}
