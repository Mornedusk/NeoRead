package neoread

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
)

// Ten pages with one 9000-character paragraph each and a formula image on page 9.
func bookFixture(t *testing.T) (*Server, Processing, layoutManifest) {
	t.Helper()
	s, p := processingFixture(t)
	s.Token = "test-secret"
	if _, err := s.Store.DB.Exec("UPDATE documents SET by_chapter=1 WHERE id='doc'"); err != nil {
		t.Fatal(err)
	}
	m := layoutManifest{Pages: 10}
	for page := 1; page <= 10; page++ {
		b := PDFBlock{ID: fmt.Sprintf("p%d-b1", page), Page: page, Label: "text", Text: strings.Repeat("Word. ", 1500)}
		b.Bounds.X, b.Bounds.Y, b.Bounds.Width, b.Bounds.Height = .1, .1, .5, .3
		m.Blocks = append(m.Blocks, b)
	}
	formula := PDFBlock{ID: "p9-b2", Page: 9, Label: "display_formula", Text: "E=mc^2", Image: "assets/p9-b2.png"}
	formula.Bounds.X, formula.Bounds.Y, formula.Bounds.Width, formula.Bounds.Height = .1, .5, .5, .1
	m.Blocks = append(m.Blocks, formula)
	dir := s.analysisDir("doc")
	if err := os.WriteFile(filepath.Join(dir, formula.Image), []byte("png"), 0600); err != nil {
		t.Fatal(err)
	}
	data, _ := json.Marshal(m)
	if err := os.WriteFile(filepath.Join(dir, "manifest.json"), data, 0600); err != nil {
		t.Fatal(err)
	}
	return s, p, m
}

func translationStatuses(t *testing.T, s *Server, id string, m layoutManifest) map[string]string {
	t.Helper()
	items, err := s.translations(id, m)
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]string{}
	for _, item := range items {
		out[item.BlockID] = item.Status
	}
	return out
}

func requestRange(t *testing.T, s *Server, from, to int) (int, translationRange) {
	t.Helper()
	w := request(t, s, "POST", "/api/documents/doc/translations/range", strings.NewReader(fmt.Sprintf(`{"fromPage":%d,"toPage":%d}`, from, to)))
	var result translationRange
	if w.Code == 202 {
		if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
			t.Fatal(err)
		}
	}
	return w.Code, result
}

func TestBookImportWaitsForAChapterRequest(t *testing.T) {
	s := testServer(t)
	s.Token = "test-secret"
	w := upload(t, s, "book.pdf", testPDF(101))
	if w.Code != 201 {
		t.Fatal(w.Body.String())
	}
	var d Document
	_ = json.Unmarshal(w.Body.Bytes(), &d)
	p, err := s.Store.processing(d.ID)
	if err != nil || !p.Enabled || p.Status != "complete" || p.Phase != "ready" {
		t.Fatalf("book import started processing: %+v %v", p, err)
	}
	if !d.ByChapter {
		t.Fatal("long PDF did not use chapter processing")
	}
}

// fakeLayout stands in for the processor: it records the requested pages and
// writes one 1020-character paragraph per page of an 80-page book.
func fakeLayout(t *testing.T) (log string) {
	t.Helper()
	dir := t.TempDir()
	log = filepath.Join(dir, "calls.log")
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("NEOREAD_NODE", executable)
	t.Setenv("NEOREAD_PROCESSOR", "fake-book-layout")
	t.Setenv("FAKE_LAYOUT_LOG", log)
	return log
}

func init() {
	log := os.Getenv("FAKE_LAYOUT_LOG")
	if log == "" {
		return
	}
	arg := func(args []string, key string) string {
		if i := slices.Index(args, key); i >= 0 && i+1 < len(args) {
			return args[i+1]
		}
		return ""
	}
	if slices.Contains(os.Args, "--outline") {
		if outline := os.Getenv("FAKE_OUTLINE"); outline != "" {
			if err := os.WriteFile(arg(os.Args, "--output"), []byte(`{"totalPages":80,"pages":[],"outline":`+outline+"}"), 0600); err == nil {
				os.Exit(0)
			}
		}
		fmt.Fprintln(os.Stderr, "PRIVATE")
		os.Exit(3)
	}
	testLayoutJobs(func(args []string) {
		out := arg(args, "--output")
		from, _ := strconv.Atoi(arg(args, "--from-page"))
		to, _ := strconv.Atoi(arg(args, "--to-page"))
		f, err := os.OpenFile(log, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
		if err != nil {
			os.Exit(1)
		}
		fmt.Fprintf(f, "%d-%d\n", from, to)
		_ = f.Close()
		if strconv.Itoa(from) == os.Getenv("FAKE_LAYOUT_FAIL_FROM") {
			os.Exit(1)
		}
		_ = os.MkdirAll(filepath.Join(out, "assets"), 0700)
		m := struct {
			layoutManifest
			Model string `json:"model"`
		}{layoutManifest{Pages: 80}, "fake"}
		for page := from; page <= to; page++ {
			b := PDFBlock{ID: fmt.Sprintf("p%d-b1", page), Page: page, Label: "text", Text: strings.Repeat("Sentence number. ", 60)}
			b.Bounds.X, b.Bounds.Y, b.Bounds.Width, b.Bounds.Height = .1, .1, .5, .3
			m.Blocks = append(m.Blocks, b)
			m.ParsedPages = append(m.ParsedPages, page)
			fmt.Printf(`{"event":"page","page":%d,"total":80}`+"\n", page)
		}
		if err := os.WriteFile(filepath.Join(out, "manifest.json"), []byte(jsonText(m)), 0600); err != nil {
			os.Exit(2)
		}
	})
}

func TestBookChapterParsesOnlyItsPagesThenTranslates(t *testing.T) {
	s := testServer(t)
	s.Token = "test-secret"
	log := fakeLayout(t)
	w := uploadChapterFixture(t, s, "book.pdf", testPDF(80))
	var d Document
	if w.Code != 201 || json.Unmarshal(w.Body.Bytes(), &d) != nil {
		t.Fatal(w.Body.String())
	}
	from, to := 1, 65
	chapter := func() translationRange {
		t.Helper()
		w := request(t, s, "POST", "/api/documents/"+d.ID+"/translations/range", strings.NewReader(fmt.Sprintf(`{"fromPage":%d,"toPage":%d}`, from, to)))
		var result translationRange
		if w.Code != 202 || json.Unmarshal(w.Body.Bytes(), &result) != nil {
			t.Fatalf("chapter request: %d %s", w.Code, w.Body.String())
		}
		return result
	}
	learn := func() {
		t.Helper()
		p, _ := s.Store.processing(d.ID)
		if p.Phase != "learning" || p.Status != "queued" || p.Chapter == nil {
			t.Fatalf("chapter not queued for parsing: %+v", p)
		}
		if err := s.processing.learnPDF(context.Background(), &p); err != nil {
			t.Fatal(err)
		}
	}
	if result := chapter(); !result.Parsing {
		t.Fatalf("unparsed chapter queued translation directly: %+v", result)
	}
	learn()
	m, err := s.readLayout(d.ID)
	if err != nil || len(m.ParsedPages) != 65 || len(m.Blocks) != 65 {
		t.Fatalf("first window: %+v %v", m.ParsedPages, err)
	}
	p, _ := s.Store.processing(d.ID)
	if p.Chapter != nil || p.Phase != "translating" || p.Status != "queued" || p.TranslationsTotal != 65 {
		t.Fatalf("parsed chapter was not queued for translation: %+v", p)
	}
	items, _ := s.translations(d.ID, m)
	for _, item := range items {
		item.Status, item.Sentences = "complete", []TranslationSentence{{Source: "x", Target: "译"}}
		if err := s.translation.saveTranslation(d.ID, item); err != nil {
			t.Fatal(err)
		}
	}
	from, to = 61, 80
	if result := chapter(); !result.Parsing {
		t.Fatalf("continuing the chapter did not parse the next pages: %+v", result)
	}
	learn()
	m, _ = s.readLayout(d.ID)
	if len(m.ParsedPages) != 80 || len(m.Blocks) != 80 || m.Blocks[65].ID != "p66-b1" {
		t.Fatalf("second window not merged: %v", m.ParsedPages)
	}
	raw, _ := os.ReadFile(filepath.Join(s.analysisDir(d.ID), "manifest.json"))
	var fields map[string]any
	if json.Unmarshal(raw, &fields) != nil || fields["model"] != "fake" {
		t.Fatal("merging dropped manifest fields")
	}
	calls, _ := os.ReadFile(log)
	if string(calls) != "1-30\n31-60\n61-65\n66-80\n" {
		t.Fatalf("layout ran for %q", calls)
	}
	statuses := translationStatuses(t, s, d.ID, m)
	if statuses["p65-b1"] != "complete" || statuses["p66-b1"] != "pending" || statuses["p80-b1"] != "pending" {
		t.Fatalf("second window statuses: %v", statuses)
	}
}

func TestChapterWindowStartsAtUnfinishedPages(t *testing.T) {
	m := layoutManifest{Pages: 100, ParsedPages: []int{1, 2, 3}}
	for page := 1; page <= 3; page++ {
		m.Blocks = append(m.Blocks, PDFBlock{ID: fmt.Sprintf("p%d-b1", page), Page: page})
	}
	items := []TranslationBlock{{BlockID: "p1-b1", Status: "complete"}, {BlockID: "p2-b1", Status: "idle"}, {BlockID: "p3-b1", Status: "complete"}}
	if start, end, ok := chapterWindow(&m, items, 1, 100); !ok || start != 2 || end != 100 {
		t.Fatalf("window %d-%d %v", start, end, ok)
	}
	items[1].Status = "complete"
	if start, end, ok := chapterWindow(&m, items, 1, 100); !ok || start != 4 || end != 100 {
		t.Fatalf("window %d-%d %v", start, end, ok)
	}
	if _, _, ok := chapterWindow(&m, items, 1, 3); ok {
		t.Fatal("finished chapter still has work")
	}
	if start, end, ok := chapterWindow(nil, nil, 5, 9); !ok || start != 5 || end != 9 {
		t.Fatalf("unparsed book window %d-%d %v", start, end, ok)
	}
}

func TestBookChapterRetryReusesParsedBatches(t *testing.T) {
	s := testServer(t)
	s.Token = "test-secret"
	log := fakeLayout(t)
	t.Setenv("FAKE_LAYOUT_FAIL_FROM", "31")
	w := uploadChapterFixture(t, s, "book.pdf", testPDF(80))
	var d Document
	if w.Code != 201 || json.Unmarshal(w.Body.Bytes(), &d) != nil {
		t.Fatal(w.Body.String())
	}
	if code, result := requestRangeFor(t, s, d.ID, 1, 65); code != 202 || !result.Parsing {
		t.Fatal(code, result)
	}
	p, err := s.Store.processing(d.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.processing.learnPDF(t.Context(), &p); err == nil {
		t.Fatal("failed parser batch reported success")
	}
	m, err := s.readLayout(d.ID)
	if err != nil || len(m.ParsedPages) != 30 || p.Chapter == nil {
		t.Fatalf("lost completed parsing or chapter request: %+v %v", m, err)
	}
	t.Setenv("FAKE_LAYOUT_FAIL_FROM", "")
	if err := s.processing.learnPDF(t.Context(), &p); err != nil {
		t.Fatal(err)
	}
	calls, _ := os.ReadFile(log)
	if string(calls) != "1-30\n31-60\n31-60\n61-65\n" {
		t.Fatalf("retry reparsed completed pages: %s", calls)
	}
	m, _ = s.readLayout(d.ID)
	if len(m.ParsedPages) != 65 || p.TranslationsTotal != 65 || p.Chapter != nil {
		t.Fatalf("retry did not queue whole chapter: %+v", p)
	}
}

func TestBookTranslatesWholeRequestedChapterWithPaperWorkers(t *testing.T) {
	s, p, m := bookFixture(t)
	var mu sync.Mutex
	translated := []string{}
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		input := readTranslationInput(t, r)
		w.Header().Set("Content-Type", "text/event-stream")
		for _, paragraph := range input.Batch.Paragraphs {
			mu.Lock()
			translated = append(translated, paragraph.BlockID)
			mu.Unlock()
			sendTranslationDelta(w, translationParagraphLine(paragraph))
		}
		finishTranslationStream(w)
	}))
	defer provider.Close()
	configureTranslationTest(t, s, provider.URL)

	if err := s.processing.learnPDF(context.Background(), &p); err != nil {
		t.Fatal(err)
	}
	if p.Status != "complete" || p.TranslationsTotal != 0 {
		t.Fatalf("book queued translation after layout: %+v", p)
	}
	for id, status := range translationStatuses(t, s, "doc", m) {
		if id == "p9-b2" && status == "pending" {
			continue
		}
		if status != "idle" {
			t.Fatalf("%s is %s before any request", id, status)
		}
	}
	if w := request(t, s, "POST", "/api/documents/doc/translations", strings.NewReader(`{}`)); w.Code != 400 {
		t.Fatal("book accepted a whole-document translation request")
	}
	if code, _ := requestRange(t, s, 0, 3); code != 400 {
		t.Fatal("accepted page 0")
	}
	if code, _ := requestRange(t, s, 4, 11); code != 400 {
		t.Fatal("accepted a page past the end")
	}

	code, result := requestRange(t, s, 2, 6)
	if code != 202 || result.Queued != 5 || result.Characters != 5*8999 || result.NextPage != 0 {
		t.Fatalf("whole chapter not queued: %d %+v", code, result)
	}
	p, _ = s.Store.processing("doc")
	if p.Status != "queued" || p.Phase != "translating" {
		t.Fatalf("range request did not queue translation: %+v", p)
	}
	if err := s.processing.processTranslation(context.Background(), &p); err != nil {
		t.Fatal(err)
	}
	sort.Strings(translated)
	if strings.Join(translated, ",") != "p2-b1,p3-b1,p4-b1,p5-b1,p6-b1" {
		t.Fatalf("translated %v", translated)
	}
	statuses := translationStatuses(t, s, "doc", m)
	for id, want := range map[string]string{"p1-b1": "idle", "p2-b1": "complete", "p5-b1": "complete", "p6-b1": "complete", "p7-b1": "idle", "p9-b2": "pending"} {
		if statuses[id] != want {
			t.Fatalf("%s is %s, want %s", id, statuses[id], want)
		}
	}
	p, _ = s.Store.processing("doc")
	if p.Status != "complete" || p.TranslationsDone != 5 || p.TranslationsTotal != 5 {
		t.Fatalf("progress counted unrequested paragraphs: %+v", p)
	}

	code, result = requestRange(t, s, 2, 6)
	if code != 202 || result.Queued != 0 || result.NextPage != 0 {
		t.Fatalf("continuing the chapter: %d %+v", code, result)
	}
}

func TestBookRangeRequestResumesPausedProcessing(t *testing.T) {
	s, p, _ := bookFixture(t)
	if err := s.processing.learnPDF(context.Background(), &p); err != nil {
		t.Fatal(err)
	}
	if got := controlRequest(t, s, stageTranslation, "pause").Processing; got.Status != p.Status || got.Paused != nil {
		t.Fatal("pause started an inactive book")
	}
	if code, result := requestRange(t, s, 1, 1); code != 202 || result.Queued != 1 {
		t.Fatalf("range request: %d %+v", code, result)
	}
	p, _ = s.Store.processing("doc")
	if !p.Enabled || p.Status != "queued" {
		t.Fatalf("explicit chapter request stayed paused: %+v", p)
	}
	if got := controlRequest(t, s, stageTranslation, "pause").Processing; got.runnable() || !got.isPaused(stageTranslation) {
		t.Fatal("pause did not disable queued work")
	}
	if code, result := requestRange(t, s, 1, 1); code != 202 || result.Queued != 0 {
		t.Fatalf("pending chapter was duplicated: %d %+v", code, result)
	}
	p, _ = s.Store.processing("doc")
	if !p.Enabled || p.Status != "queued" {
		t.Fatalf("pending chapter did not resume: %+v", p)
	}
}
