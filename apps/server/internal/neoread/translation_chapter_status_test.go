package neoread

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func requestChapterStatus(t *testing.T, s *Server, body string) (int, translationChapterStatus) {
	t.Helper()
	w := request(t, s, "POST", "/api/documents/doc/translations/page-range-status", strings.NewReader(body))
	var out translationChapterStatus
	if w.Code == 200 {
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
	}
	return w.Code, out
}

func TestBookPDFChapterStatusReportsUnparsedAndParsingPages(t *testing.T) {
	s, _, m := bookFixture(t)
	m.ParsedPages = []int{1, 2, 3}
	m.Blocks = m.Blocks[:3]
	for _, b := range m.Blocks[1:3] {
		b.ID = strings.Replace(b.ID, "-b1", "-b2", 1)
		m.Blocks = append(m.Blocks, b)
	}
	data, _ := json.Marshal(m)
	if err := os.WriteFile(filepath.Join(s.analysisDir("doc"), "manifest.json"), data, 0600); err != nil {
		t.Fatal(err)
	}
	code, got := requestChapterStatus(t, s, `{"fromPage":2,"toPage":5}`)
	if code != 200 || got.Key != "pages:2-5" || got.Unparsed != 2 || got.Parsing || got.Idle != 4 {
		t.Fatalf("%d %+v", code, got)
	}
	p, _ := s.Store.processing("doc")
	p.Chapter, p.Phase, p.Status, p.Enabled = &PageRange{4, 6}, "learning", "queued", true
	if err := s.Store.saveProcessing(p); err != nil {
		t.Fatal(err)
	}
	if _, got = requestChapterStatus(t, s, `{"fromPage":2,"toPage":5}`); !got.Parsing {
		t.Fatalf("%+v", got)
	}
	controlRequest(t, s, stageLayout, "pause")
	if _, got = requestChapterStatus(t, s, `{"fromPage":2,"toPage":5}`); !got.Parsing {
		t.Fatal("paused chapter lost its pending layout request", got)
	}
	if _, got = requestChapterStatus(t, s, `{"fromPage":1,"toPage":2}`); got.Parsing || got.Unparsed != 0 {
		t.Fatalf("%+v", got)
	}
}
