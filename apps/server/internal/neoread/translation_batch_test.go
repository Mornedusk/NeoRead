package neoread

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"neoread.local/server/internal/fault"
	"neoread.local/server/internal/harness"
)

func configureTranslationTest(t *testing.T, s *Server, url string) {
	t.Helper()
	configureTestStream(t, s, url, "")
}
func translationParagraphLine(p translationParagraph) string {
	data, _ := json.Marshal(map[string]any{"blockId": p.BlockID, "sentences": []TranslationSentence{{Source: p.Source, Target: "译文。"}}})
	return string(data) + "\n"
}
func translationLine(b PDFBlock) string {
	return translationParagraphLine(translationParagraph{BlockID: b.ID, SourceHash: translationHash(translationSource(b)), Source: translationSource(b)})
}

type translationTestInput struct {
	Title       string           `json:"title"`
	Author      string           `json:"author"`
	FrontMatter []string         `json:"frontMatter"`
	Batch       translationBatch `json:"batch"`
}

func readTranslationInput(t *testing.T, r *http.Request) translationTestInput {
	t.Helper()
	var request struct {
		Messages []struct {
			Content string `json:"content"`
		} `json:"messages"`
	}
	if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
		t.Error(err)
		return translationTestInput{}
	}
	prompt := request.Messages[len(request.Messages)-1].Content
	_, raw, ok := strings.Cut(prompt, "输入资料：\n")
	if !ok {
		t.Error("missing batch input")
		return translationTestInput{}
	}
	var input translationTestInput
	// The batch JSON is followed by a closing reminder; decode only the JSON value.
	if err := json.NewDecoder(strings.NewReader(raw)).Decode(&input); err != nil {
		t.Error(err)
	}
	return input
}
func TestTranslationBatchBoundariesAndContext(t *testing.T) {
	m := layoutManifest{}
	for i, source := range []string{"一二三四五六七", "八九十甲乙丙丁", "第三段", "第四段", "第五段"} {
		m.Blocks = append(m.Blocks, PDFBlock{ID: fmt.Sprintf("p1-b%d", i+1), Page: 1, Label: "text", Text: source})
	}
	items := []TranslationBlock{}
	for _, b := range m.Blocks {
		items = append(items, newTranslation(b))
	}
	batches := translationBatches(m, items, 10)
	if len(batches) != 2 || len(batches[0].Paragraphs) != 2 || batches[0].Paragraphs[1].Source != "八九十甲乙丙丁" {
		t.Fatalf("split paragraph or counted UTF-8 bytes: %+v", batches)
	}
	if len(batches[0].After) != 2 || len(batches[1].Before) != 2 {
		t.Fatalf("missing context: %+v", batches)
	}
	items[0].Status = "complete"
	retry := translationBatches(m, items, 10)
	if len(retry[0].Paragraphs) != 1 || retry[0].Paragraphs[0].BlockID != m.Blocks[1].ID || retry[0].After[0].BlockID != m.Blocks[2].ID {
		t.Fatal("retry changed boundaries or regenerated completed text")
	}
	prompt := translationPrompt(Document{Title: "论文标题", Author: "作者"}, m, batches[0], "")
	if !strings.Contains(prompt, `"title":"论文标题"`) || !strings.Contains(prompt, `"author":"作者"`) {
		t.Fatal("metadata not attached")
	}
}

func TestTranslationPaperBatchSizeAndContext(t *testing.T) {
	var m layoutManifest
	var items []TranslationBlock
	for i := range 24 {
		b := PDFBlock{ID: fmt.Sprintf("p1-b%d", i+1), Page: 1, Label: "text", Text: strings.Repeat("Sentence. ", 40) + "Done."}
		m.Blocks = append(m.Blocks, b)
		items = append(items, newTranslation(b))
	}
	batches := translationBatches(m, items, translationBatchCharacters)
	if len(batches) != 3 {
		t.Fatalf("got %d batches for 24 paper paragraphs", len(batches))
	}
	for i, batch := range batches {
		if len(batch.Paragraphs) != 8 || batch.Paragraphs[0].BlockID != m.Blocks[i*8].ID {
			t.Fatalf("batch %d has %d paragraphs", i, len(batch.Paragraphs))
		}
	}
	middle := batches[1]
	if len(middle.Before) != 2 || len(middle.After) != 2 || middle.Before[0].BlockID != "p1-b7" || middle.Before[1].BlockID != "p1-b8" || middle.After[0].BlockID != "p1-b17" || middle.After[1].BlockID != "p1-b18" {
		t.Fatal("missing adjacent paragraphs")
	}
}
func TestTranslationJSONLPublishesOnlyCompleteValidatedLines(t *testing.T) {
	p := translationParagraph{BlockID: "p1-b1", SourceHash: "version", Source: "Sentence."}
	var saved []TranslationBlock
	d := newTranslationJSONL(translationBatch{Paragraphs: []translationParagraph{p}})
	line := translationParagraphLine(p)
	for _, chunk := range []string{`{"oops":`, "\n", strings.Replace(line, "p1-b1", "p1-b9", 1), line[:len(line)-1]} {
		rows, err := d.feed(chunk)
		saved = append(saved, rows...)
		if err != nil {
			t.Fatal(err)
		}
	}
	if len(saved) != 0 {
		t.Fatal("published invalid or incomplete line")
	}
	rows, err := d.feed("\n" + line)
	saved = append(saved, rows...)
	if err != nil {
		t.Fatal(err)
	}
	if len(saved) != 1 || saved[0].BlockID != p.BlockID {
		t.Fatalf("line not published immediately or duplicate overwritten: %+v", saved)
	}
}
func sendTranslationDelta(w http.ResponseWriter, text string) {
	fmt.Fprintln(w, jsonText(text))
	w.(http.Flusher).Flush()
}
func finishTranslationStream(w http.ResponseWriter) {
	fmt.Fprintln(w, "done")
	w.(http.Flusher).Flush()
}
func waitTranslationSignal(t *testing.T, ch <-chan string) string {
	t.Helper()
	select {
	case id := <-ch:
		return id
	case <-time.After(10 * time.Second):
		t.Fatal("timed out")
		return ""
	}
}
func TestTranslationRunsThreeBatchesAndSavesBeforeProviderCompletes(t *testing.T) {
	s, p, m := translationFixture(t)
	m.Blocks = append(m.Blocks, m.Blocks[1], m.Blocks[1])
	m.Blocks[2].ID = "p1-b3"
	m.Blocks[3].ID = "p1-b4"
	for i := range m.Blocks {
		m.Blocks[i].Text = strings.Repeat(fmt.Sprintf("段%d", i), translationBatchCharacters/2+1)
	}
	started := make(chan string, 4)
	released := make(chan struct{})
	defer close(released)
	var active, maxActive atomic.Int32
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		batch := readTranslationInput(t, r).Batch
		n := active.Add(1)
		defer active.Add(-1)
		for old := maxActive.Load(); n > old; old = maxActive.Load() {
			if maxActive.CompareAndSwap(old, n) {
				break
			}
		}
		started <- batch.Paragraphs[0].BlockID
		w.Header().Set("Content-Type", "text/event-stream")
		// A repeated JSONL record must not advance the persisted progress twice.
		line := translationParagraphLine(batch.Paragraphs[0])
		sendTranslationDelta(w, line+line)
		select {
		case <-released:
		case <-r.Context().Done():
			return
		}
		finishTranslationStream(w)
	}))
	// Close release before the HTTP server so blocked handlers cannot hang cleanup.
	t.Cleanup(provider.Close)
	configureTranslationTest(t, s, provider.URL)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- s.translation.settleTranslations(ctx, &p, m) }()
	first, second, third := waitTranslationSignal(t, started), waitTranslationSignal(t, started), waitTranslationSignal(t, started)
	if first == second || first == third || second == third || first == "p1-b4" || second == "p1-b4" || third == "p1-b4" {
		t.Fatalf("bad batch scheduling: %s %s %s", first, second, third)
	}
	deadline := time.Now().Add(10 * time.Second)
	for {
		items, err := s.translations("doc", m)
		if err != nil {
			t.Fatal(err)
		}
		if items[0].Status == "complete" && items[1].Status == "complete" && items[2].Status == "complete" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("paragraphs waited for provider completion")
		}
		time.Sleep(time.Millisecond)
	}
	select {
	case <-started:
		t.Fatal("started a fourth concurrent batch")
	default:
	}
	cancel()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("workers ignored cancellation")
	}
	items, _ := s.translations("doc", m)
	if maxActive.Load() != 3 || items[0].Status != "complete" || items[1].Status != "complete" || items[2].Status != "complete" || items[3].Status != "pending" {
		t.Fatalf("lost partial results or exceeded concurrency: max=%d %+v", maxActive.Load(), items)
	}
	saved, err := s.Store.processing("doc")
	if err != nil || saved.Phase != "translating" || saved.TranslationsDone != 3 || saved.TranslationsTotal != 4 {
		t.Fatalf("streamed progress was not persisted: %+v, %v", saved, err)
	}
}
func TestTranslationSubscriptionSnapshotAndLiveLine(t *testing.T) {
	s, _, m := translationFixture(t)
	server := httptest.NewServer(s.Handler())
	defer server.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "GET", server.URL+"/api/documents/doc/translations/stream", nil)
	req.Header.Set("Authorization", "Bearer test-secret")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	scan := bufio.NewScanner(res.Body)
	next := func() string {
		t.Helper()
		for scan.Scan() {
			if strings.HasPrefix(scan.Text(), "data: ") {
				return strings.TrimPrefix(scan.Text(), "data: ")
			}
		}
		t.Fatalf("stream ended: %v", scan.Err())
		return ""
	}
	if !strings.Contains(next(), `"pending"`) {
		t.Fatal("missing initial snapshot")
	}
	t1 := newTranslation(m.Blocks[0])
	t1.Status = "complete"
	t1.Sentences = []TranslationSentence{{Source: m.Blocks[0].Text, Target: "译文"}}
	if err = s.translation.saveTranslation("doc", t1); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(next(), `"complete"`) {
		t.Fatal("saved line not pushed")
	}
	cancel()
	res.Body.Close()
	req, _ = http.NewRequest("GET", server.URL+"/api/documents/doc/translations/stream", nil)
	req.Header.Set("Authorization", "Bearer test-secret")
	res, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	scan = bufio.NewScanner(res.Body)
	if !strings.Contains(next(), `"complete"`) {
		t.Fatal("reconnect lost committed paragraph")
	}
}
func TestTranslationTruncatedBatchRetainsRowsAndRetriesOnlyMissing(t *testing.T) {
	s, p, m := translationFixture(t)
	var calls atomic.Int32
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		batch := readTranslationInput(t, r).Batch
		w.Header().Set("Content-Type", "text/event-stream")
		if calls.Add(1) == 1 {
			sendTranslationDelta(w, translationParagraphLine(batch.Paragraphs[0]))
			tail := translationParagraphLine(batch.Paragraphs[1])
			sendTranslationDelta(w, tail[:len(tail)/2])
			return // Upstream disconnects without a successful terminal event.
		}
		if len(batch.Paragraphs) != 1 || batch.Paragraphs[0].BlockID != m.Blocks[1].ID {
			t.Errorf("regenerated completed row: %+v", batch.Paragraphs)
		}
		sendTranslationDelta(w, translationParagraphLine(batch.Paragraphs[0]))
		finishTranslationStream(w)
	}))
	defer provider.Close()
	configureTranslationTest(t, s, provider.URL)
	if err := s.processing.processTranslation(t.Context(), &p); err != nil {
		t.Fatal(err)
	}
	items, err := s.translations("doc", m)
	if err != nil || calls.Load() != 1 || p.Status != "waiting" || p.Detail != "翻译已暂停：missing terminal" ||
		items[0].Status != "complete" || items[1].Status != "pending" {
		t.Fatalf("partial progress lost: %+v %+v %v", p, items, err)
	}
	s.processing.queue.wakeProcessing()
	if p, err = s.Store.processing("doc"); err != nil {
		t.Fatal(err)
	}
	if err := s.processing.processTranslation(t.Context(), &p); err != nil {
		t.Fatal(err)
	}
	items, _ = s.translations("doc", m)
	if calls.Load() != 2 || items[0].Status != "complete" || items[1].Status != "complete" {
		t.Fatal("resume failed")
	}
}
func TestTranslateBatchUsesBatchDeadline(t *testing.T) {
	s, _, m := translationFixture(t)
	batch := translationBatch{Paragraphs: m.translationParagraphs()}
	service := s.taskGenerationService(AIConfig{Primary: "codex"}, taskTranslation)
	var observed time.Duration
	service.harness = adapterFunc(func(ctx context.Context, _ harness.Request, emit func(harness.Event) error) (harness.Result, error) {
		if deadline, ok := ctx.Deadline(); ok {
			observed = time.Until(deadline)
		}
		var text strings.Builder
		for _, paragraph := range batch.Paragraphs {
			line := translationParagraphLine(paragraph)
			text.WriteString(line)
			if err := emit(harness.Event{Text: line}); err != nil {
				return harness.Result{}, err
			}
		}
		return harness.Result{Text: text.String(), FinishReason: "stop"}, nil
	})
	if err := s.translation.translateBatch(t.Context(), Document{ID: "doc"}, m, batch, service, func() {}); err != nil {
		t.Fatal(err)
	}
	if observed < translationBatchTimeout-time.Second || observed > translationBatchTimeout {
		t.Fatalf("provider deadline in %v, want %v", observed, translationBatchTimeout)
	}
}

func TestTranslationDeadlineDoesNotChangeChatDeadline(t *testing.T) {
	for _, timeout := range []time.Duration{0, translationBatchTimeout} {
		service := &GenerationService{primary: "codex", timeout: timeout}
		service.harness = adapterFunc(func(ctx context.Context, _ harness.Request, emit func(harness.Event) error) (harness.Result, error) {
			deadline, ok := ctx.Deadline()
			want := timeout
			if want == 0 {
				want = 15 * time.Minute
			}
			if !ok || time.Until(deadline) > want || time.Until(deadline) < want-time.Second {
				t.Errorf("unexpected timeout: %v", time.Until(deadline))
			}
			if err := emit(harness.Event{Text: "ok"}); err != nil {
				return harness.Result{}, err
			}
			return harness.Result{Text: "ok", FinishReason: "stop"}, nil
		})
		if _, err := service.Generate(context.Background(), AIInput{}, false, nil); err != nil {
			t.Fatal(err)
		}
	}
}

func TestTranslationJSONLRepairsUnescapedLatexBackslashes(t *testing.T) {
	p := translationParagraph{BlockID: "p1-b2", SourceHash: "h2", Source: "Two."}
	d := newTranslationJSONL(translationBatch{Paragraphs: []translationParagraph{p}})
	line := `{"blockId":"p1-b2","sourceHash":"h2","sentences":[{"source":"Two.","target":"$\pi$、$\eta$、$\ll$、$\log n$"}]}`
	items, err := d.feed(line + "\n")
	if err != nil || len(items) != 1 {
		t.Fatal(items, err)
	}
	got := items[0]
	if !d.received[p.BlockID] || len(got.Sentences) != 1 || got.Sentences[0].Target != `$\pi$、$\eta$、$\ll$、$\log n$` {
		t.Fatalf("unescaped LaTeX was not repaired: decoder=%+v block=%+v", d, got)
	}
}

func TestTranslationJSONLKeepsServerSourceHash(t *testing.T) {
	p := translationParagraph{BlockID: "p1-b2", SourceHash: "h2", Source: "Two."}
	d := newTranslationJSONL(translationBatch{Paragraphs: []translationParagraph{p}})
	// A model that still echoes a miscopied hash must not fail the paragraph.
	line := `{"blockId":"p1-b2","sourceHash":"stale","sentences":[{"source":"Two.","target":"二。"}]}`
	items, err := d.feed(line + "\n")
	if err != nil || len(items) != 1 {
		t.Fatal(items, err)
	}
	got := items[0]
	if !d.received[p.BlockID] || got.SourceHash != "h2" {
		t.Fatalf("paragraph was not saved under the sent hash: decoder=%+v block=%+v", d, got)
	}
	prompt := translationPrompt(Document{Title: "t"}, layoutManifest{Pages: 1}, translationBatch{Paragraphs: []translationParagraph{p}}, "")
	if strings.Contains(prompt, "sourceHash") || strings.Contains(prompt, `"h2"`) {
		t.Fatal("prompt still asks the model for source hashes")
	}
}

func TestRepairInvalidJSONEscapesPreservesValidEscapesAndOutsideText(t *testing.T) {
	valid := `{"target":"quote: \" newline: \n unicode: \u03c0 slash: \\ solidus: \/"}`
	if got, changed := repairInvalidJSONEscapes(valid); changed || got != valid {
		t.Fatalf("valid JSON changed: changed=%v %q", changed, got)
	}
	broken := `{"target":"$\pi$"}\tail`
	want := `{"target":"$\\pi$"}\tail`
	if got, changed := repairInvalidJSONEscapes(broken); !changed || got != want {
		t.Fatalf("wrong repair: changed=%v got=%q want=%q", changed, got, want)
	}
}

func TestTranslationJSONLNamesStructurallyBrokenLines(t *testing.T) {
	a, b := translationParagraph{BlockID: "p1-b1", SourceHash: "h1", Source: "One."}, translationParagraph{BlockID: "p1-b2", SourceHash: "h2", Source: "Two."}
	d := newTranslationJSONL(translationBatch{Paragraphs: []translationParagraph{a, b}})
	for _, line := range []string{"```jsonl", `{"blockId":"p1-b2","sourceHash":"h2","sentences":`, translationParagraphLine(a)} {
		if _, err := d.feed(strings.TrimSuffix(line, "\n") + "\n"); err != nil {
			t.Fatal(err)
		}
	}
	if !strings.HasPrefix(d.invalid["p1-b2"].message, "第 2 行不是合法的 JSON") || d.malformed != 1 || !strings.HasPrefix(d.firstMalformed, "第 1 行") || !d.received["p1-b1"] {
		t.Fatalf("broken lines not attributed: %+v %d %q", d.invalid, d.malformed, d.firstMalformed)
	}
}
func TestTranslationPausesOnProviderFailure(t *testing.T) {
	for _, failAt := range []int{1, 2} {
		t.Run(fmt.Sprintf("attempt-%d", failAt), func(t *testing.T) {
			s, p, m := translationFixture(t)
			const detail = "codex: unknown provider failure 732"
			calls := 0
			installHarness(t, s, "codex", func(_ context.Context, req harness.Request, emit func(harness.Event) error) (harness.Result, error) {
				calls++
				if calls == 1 {
					if failAt == 2 {
						return harnessReply(emit, translationLine(m.Blocks[0]))
					}
					if err := emit(harness.Event{Text: translationLine(m.Blocks[0])}); err != nil {
						return harness.Result{}, err
					}
				}
				if calls == failAt {
					return harness.Result{}, errors.New(detail)
				}
				return harnessReply(emit, translationLine(m.Blocks[1]))
			})
			if err := s.writeAIConfig(AIConfig{Primary: "codex"}); err != nil {
				t.Fatal(err)
			}
			if err := s.processing.processTranslation(t.Context(), &p); err != nil {
				t.Fatal(err)
			}
			items, err := s.translations("doc", m)
			if err != nil || calls != failAt || p.Status != "waiting" || p.WaitReason != "upstream" || p.Detail != "翻译已暂停："+detail ||
				items[0].Status != "complete" || items[1].Status != "pending" || items[1].Error != "" {
				t.Fatal(calls, p, items, err)
			}
			s.processing.queue.wakeProcessing()
			if p, err = s.Store.processing("doc"); err != nil {
				t.Fatal(err)
			}
			if err := s.processing.processTranslation(t.Context(), &p); err != nil || p.Status != "complete" || p.TranslationsDone != 2 || calls != failAt+1 {
				t.Fatal(calls, p, err)
			}
		})
	}
}

func TestTranslationLocalErrorsDoNotBlockProvider(t *testing.T) {
	for _, cause := range []error{context.Canceled, fault.New(fault.ErrorSave, "save failed")} {
		t.Run(cause.Error(), func(t *testing.T) {
			s, _, m := translationFixture(t)
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			service := &GenerationService{primary: "codex", harness: adapterFunc(func(context.Context, harness.Request, func(harness.Event) error) (harness.Result, error) {
				if cause == context.Canceled {
					cancel()
				}
				return harness.Result{}, cause
			})}
			batch := translationBatch{Paragraphs: m.translationParagraphs()}
			err := s.translation.translateBatch(ctx, Document{ID: "doc"}, m, batch, service, func() {})
			var blocked agentBlockedError
			if !errors.Is(err, cause) || errors.As(err, &blocked) {
				t.Fatal(err)
			}
		})
	}
}

func TestTranslationAsksOnceMoreForParagraphsTheModelSkipped(t *testing.T) {
	s, p, m := translationFixture(t)
	var calls atomic.Int32
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		batch := readTranslationInput(t, r).Batch
		if calls.Add(1) == 2 && (len(batch.Paragraphs) != 1 || batch.Paragraphs[0].BlockID != m.Blocks[1].ID) {
			t.Errorf("follow-up did not ask for the skipped paragraph only: %+v", batch.Paragraphs)
		}
		// The model ends normally after the first paragraph it was given.
		writeTestReply(w, translationParagraphLine(batch.Paragraphs[0]))
	}))
	defer provider.Close()
	configureTranslationTest(t, s, provider.URL)
	if err := s.translation.settleTranslations(context.Background(), &p, m); err != nil {
		t.Fatal(err)
	}
	items, _ := s.translations("doc", m)
	if calls.Load() != 2 || items[0].Status != "complete" || items[1].Status != "complete" {
		t.Fatalf("skipped paragraph not recovered: calls=%d %+v", calls.Load(), items)
	}
	if _, err := os.Stat(filepath.Join(s.Store.Root, "cache", "doc", "translation-failures")); !os.IsNotExist(err) {
		t.Fatal("recorded a failure for a recovered batch")
	}
}
func TestTranslationFailureNamesTheCauseAndKeepsTheOutput(t *testing.T) {
	s, p, m := translationFixture(t)
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		batch := readTranslationInput(t, r).Batch
		text := "not json at all\n"
		if len(batch.Paragraphs) == 2 {
			text = translationParagraphLine(batch.Paragraphs[0])
		}
		writeTestReply(w, text)
	}))
	defer provider.Close()
	configureTranslationTest(t, s, provider.URL)
	if err := s.translation.settleTranslations(context.Background(), &p, m); err != nil {
		t.Fatalf("individual failure interrupted processing: %v", err)
	}
	items, _ := s.translations("doc", m)
	want := "补译后仍未完成：模型只返回了 0/1 段，另有 1 行无法解析（第 1 行不是合法的 JSON"
	if items[0].Status != "complete" || items[1].Status != "failed" || !strings.HasPrefix(items[1].Error, want) {
		t.Fatalf("failure cause not recorded: %+v", items[1])
	}
	dir := filepath.Join(s.Store.Root, "cache", "doc", "translation-failures")
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 1 {
		t.Fatalf("diagnostic not written: %v %v", entries, err)
	}
	data, _ := os.ReadFile(filepath.Join(dir, entries[0].Name()))
	cut := strings.Index(string(data), "--- raw output ---")
	if cut < 0 || !strings.Contains(string(data)[:cut], "=== attempt 2:") {
		t.Fatal("trusted retry statistics must precede all model output")
	}
	for _, part := range []string{"batch: p1-b1…p1-b2 (2 paragraphs)", "failed p1-b2: " + want, "=== attempt 2: 1 paragraphs requested, 0 saved, 1 output lines, 1 unparsable", "not json at all"} {
		if !strings.Contains(string(data), part) {
			t.Fatalf("diagnostic misses %q:\n%s", part, data)
		}
	}
	// Only the most recent diagnostics are kept.
	batch := translationBatch{Paragraphs: []translationParagraph{{BlockID: "p1-b2"}}}
	attempt := &translationAttempt{decoder: newTranslationJSONL(batch)}
	for i := 0; i < translationFailureLogs+2; i++ {
		s.translation.recordTranslationFailure("doc", batch, []*translationAttempt{attempt}, []TranslationBlock{{BlockID: "p1-b2", Error: "x"}})
	}
	if entries, _ = os.ReadDir(dir); len(entries) != translationFailureLogs {
		t.Fatalf("kept %d diagnostics", len(entries))
	}
}

func TestTranslationPromptSendsMathTextButAlignsExtractedText(t *testing.T) {
	text := "where L (1) i ( ξ ) are polynomials. They interpolate."
	m := layoutManifest{Blocks: []PDFBlock{{ID: "p1-b1", Page: 1, Label: "text", Text: text, MathText: "where L^{(1)}_{i} ( ξ ) are polynomials. They interpolate."}}}
	paragraphs := m.translationParagraphs()
	if paragraphs[0].Source != text || paragraphs[0].SourceHash != translationHash(text) {
		t.Fatalf("paragraph = %+v", paragraphs[0])
	}
	prompt := translationPrompt(Document{Title: "Test"}, m, translationBatch{Paragraphs: paragraphs}, "")
	if !strings.Contains(prompt, `"source":"where L^{(1)}_{i} ( ξ ) are polynomials. They interpolate."`) || strings.Contains(prompt, `"source":"where L (1)`) {
		t.Fatalf("prompt does not carry mathText:\n%s", prompt)
	}
	d := newTranslationJSONL(translationBatch{Paragraphs: paragraphs})
	line := `{"blockId":"p1-b1","sentences":[{"source":"where $L^{(1)}_i(\\xi)$ are polynomials.","target":"其中 $L^{(1)}_i(\\xi)$ 是多项式。"},{"source":"They interpolate.","target":"它们用于插值。"}]}` + "\n"
	saved, err := d.feed(line)
	if err != nil {
		t.Fatal(err)
	}
	if len(saved) != 1 || saved[0].SourceHash != translationHash(text) || len(saved[0].Sentences) != 2 {
		t.Fatalf("saved = %+v", saved)
	}
}
