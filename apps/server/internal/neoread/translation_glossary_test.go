package neoread

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"neoread.local/server/internal/diagnostics"
	"neoread.local/server/internal/fault"
	"neoread.local/server/internal/harness"
)

const termSource = "rotating magnetic field (RMF). RMF. Magnetic flux density. Plasma wave propagation. Quantum field theory. Optical signal processing. "

func termLayout(n int, text string) layoutManifest {
	m := layoutManifest{}
	for i := range n {
		m.Blocks = append(m.Blocks, PDFBlock{ID: fmt.Sprintf("p1-b%d", i+1), Label: "text", Page: 1, Text: text + strings.Repeat("x", translationBatchCharacters)})
	}
	return m
}

func termReply(t *testing.T, r harness.Request, source, target string) string {
	t.Helper()
	_, raw, _ := strings.Cut(r.Prompt, "输入资料：\n")
	var candidates []glossaryCandidate
	if err := json.Unmarshal([]byte(raw), &candidates); err != nil || len(candidates) < 8 || len(candidates) > 48 || len(r.Images) > 0 || r.Chat {
		t.Errorf("invalid glossary request: %v, %d", err, len(candidates))
	}
	for _, c := range candidates {
		if c.Source == source {
			return fmt.Sprintf(`{"entries":[{"id":%d,"target":%q,"mode":"prefer"}]}`, c.ID, target)
		}
	}
	t.Errorf("missing candidate %s", source)
	return ""
}

func termBatch(t *testing.T, r harness.Request) translationBatch {
	t.Helper()
	_, raw, _ := strings.Cut(r.Prompt, "输入资料：\n")
	var input translationTestInput
	if err := json.NewDecoder(strings.NewReader(raw)).Decode(&input); err != nil {
		t.Error(err)
	}
	return input.Batch
}

func termLine(p translationParagraph) string {
	target := "这是该段落的完整中文译文。"
	for _, piece := range p.Protected {
		target += piece.Token
	}
	return jsonText(map[string]string{"blockId": p.BlockID, "target": target}) + "\n"
}

func TestGlossaryFrozenBeforeParallelBatches(t *testing.T) {
	for _, n := range []int{3, 5} {
		t.Run(fmt.Sprint(n), func(t *testing.T) {
			s, p, _ := translationFixture(t)
			m := termLayout(n, termSource)
			if _, err := s.Store.DB.Exec("INSERT OR REPLACE INTO settings(key,value) VALUES('neoread',?)", fmt.Sprintf(`{"textTranslationConcurrency":%d}`, n)); err != nil {
				t.Fatal(err)
			}
			var calls atomic.Int32
			started, finished := make(chan string, n), make(chan string, n)
			release := map[string]chan struct{}{}
			for _, b := range m.Blocks {
				release[b.ID] = make(chan struct{})
			}
			installHarness(t, s, "codex", func(ctx context.Context, r harness.Request, emit func(harness.Event) error) (harness.Result, error) {
				if r.SystemPrompt == glossarySystemPrompt {
					calls.Add(1)
					if unlock := s.Store.processingLocks.tryLock("doc"); unlock == nil {
						t.Error("model under processing lock")
					} else {
						unlock()
					}
					if deadline, ok := ctx.Deadline(); !ok || time.Until(deadline) > 15*time.Second {
						t.Error("no independent deadline")
					}
					if err := emit(harness.Event{Metrics: []harness.ModelTokens{{Model: "terms", Tokens: &harness.TokenCounts{InputTokens: 10, OutputTokens: 2, TotalTokens: 12}}}}); err != nil {
						return harness.Result{}, err
					}
					return harnessReply(emit, termReply(t, r, "rotating magnetic field", "旋转磁场"))
				}
				batch := termBatch(t, r)
				if calls.Load() != 1 || !slices.Equal(batch.Glossary, []glossaryTerm{{"rotating magnetic field", "旋转磁场"}}) {
					t.Errorf("inconsistent batch: %v", batch.Glossary)
				}
				block := batch.Paragraphs[0]
				if len(block.Protected) != 2 {
					t.Errorf("missing hard locks: %v", block.Protected)
				}
				started <- block.BlockID
				select {
				case <-ctx.Done():
					return harness.Result{}, ctx.Err()
				case <-release[block.BlockID]:
				}
				result, err := harnessReply(emit, termLine(block))
				finished <- block.BlockID
				return result, err
			})
			if err := s.writeAIConfig(AIConfig{Primary: "codex"}); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			done := make(chan error, 1)
			go func() { done <- s.translation.settleTranslations(ctx, &p, m) }()
			for range n {
				waitTranslationSignal(t, started)
			}
			for i := n - 1; i >= 0; i-- {
				id := m.Blocks[i].ID
				close(release[id])
				if waitTranslationSignal(t, finished) != id {
					t.Fatal("unexpected finish order")
				}
			}
			if err := <-done; err != nil {
				t.Fatal(err)
			}
			if p.TranslationsDone != n || p.TranslationsTotal != n || calls.Load() != 1 {
				t.Fatalf("progress %d/%d, glossary calls %d", p.TranslationsDone, p.TranslationsTotal, calls.Load())
			}
			items, err := s.translations("doc", m)
			if err != nil || len(items) != n {
				t.Fatal(err, len(items))
			}
			for _, item := range items {
				if item.Status != "complete" || item.Target != "这是该段落的完整中文译文。RMFRMF" {
					t.Errorf("lost lock: %+v", item)
				}
			}
			var body string
			if err = s.Store.DB.QueryRow("SELECT body FROM processing_usage WHERE json_extract(body,'$.target')='glossary'").Scan(&body); err != nil {
				t.Fatal(err)
			}
			var usage UsageCall
			if json.Unmarshal([]byte(body), &usage) != nil || usage.Stage != "translating" || usage.Status != "complete" || usage.Models[0].Tokens.TotalTokens != 12 {
				t.Error(body)
			}
			// A preference change applies only to future work.
			prompt := "新术语"
			if err = s.writeAIConfig(AIConfig{Primary: "codex", TranslationPrompt: &prompt}); err != nil {
				t.Fatal(err)
			}
			if err = s.translation.settleTranslations(ctx, &p, m); err != nil || calls.Load() != 1 {
				t.Fatal(err, calls.Load())
			}
			after, err := s.translations("doc", m)
			if err != nil || jsonText(items) != jsonText(after) {
				t.Fatal("completed translation changed")
			}
		})
	}
}

func TestGlossaryIncrementalAndIsolated(t *testing.T) {
	s, _, _ := translationFixture(t)
	if _, err := s.Store.DB.Exec(`INSERT INTO documents(id,type,title,author,size,created_at,last_opened_at) VALUES('other','pdf','','',0,'','')`); err != nil {
		t.Fatal(err)
	}
	var calls atomic.Int32
	installHarness(t, s, "codex", func(ctx context.Context, r harness.Request, emit func(harness.Event) error) (harness.Result, error) {
		switch calls.Add(1) {
		case 1:
			return harnessReply(emit, termReply(t, r, "rotating magnetic field", "旋转磁场"))
		case 2:
			if strings.Contains(r.Prompt, `"source":"rotating magnetic field"`) {
				t.Error("frozen term offered again")
			}
			return harnessReply(emit, termReply(t, r, "deep neural network", "深度神经网络"))
		case 3:
			return harnessReply(emit, termReply(t, r, "rotating magnetic field", "旋转场"))
		case 4:
			return harnessReply(emit, termReply(t, r, "rotating magnetic field", "回转磁场"))
		default:
			t.Error("unexpected extraction")
			return harnessReply(emit, "{}")
		}
	})
	if err := s.writeAIConfig(AIConfig{Primary: "codex"}); err != nil {
		t.Fatal(err)
	}
	config := s.aiConfig()
	m := termLayout(3, termSource)
	check := func(s *Server, id, want string) {
		t.Helper()
		idx, err := s.translation.prepareGlossary(t.Context(), Document{ID: id}, m, config, 3, true)
		if err != nil {
			t.Fatal(err)
		}
		p := prepareBlock(translationParagraph{Source: "rotating magnetic field and deep neural network RMF"}, "test", 0, idx)
		if len(p.preferred) == 0 || p.preferred[0].Target != want || len(p.Protected) != 1 {
			t.Fatalf("unexpected glossary %+v", p)
		}
		if strings.Contains(m.Blocks[0].Text, "deep neural") && (len(p.preferred) != 2 || p.preferred[1].Target != "深度神经网络") {
			t.Error(p.preferred)
		}
	}
	check(s, "doc", "旋转磁场")
	check(s, "doc", "旋转磁场")
	reopened, err := OpenStore(s.Store.Root)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	next := NewServer(reopened, "test", "")
	defer next.Close()
	check(next, "doc", "旋转磁场")
	if calls.Load() != 1 {
		t.Fatal("cold on retry")
	}
	m = termLayout(3, termSource+"另译（rotating magnetic field）。deep neural network (DNN). Spectral feature extraction. Mutual information estimation. ")
	check(s, "doc", "旋转磁场")
	check(s, "doc", "旋转磁场")
	m = termLayout(3, termSource)
	check(s, "other", "旋转场")
	preference := "优先采用回转磁场"
	config.TranslationPrompt = &preference
	check(s, "doc", "回转磁场")
	config.TranslationPrompt = nil
	check(s, "doc", "旋转磁场")
	if calls.Load() != 4 {
		t.Fatal(calls.Load())
	}
}

func TestGlossaryFallbackAndWaiting(t *testing.T) {
	for _, test := range []struct {
		name, response string
		err            error
	}{
		{"timeout", "", context.DeadlineExceeded},
		{"format", "{", nil},
		{"duplicate", `{"entries":[{"id":99,"id":1,"target":"虚构","mode":"prefer"}]}`, nil},
		{"unknown", `{"entries":[{"id":99,"target":"虚构","mode":"prefer"}]}`, nil},
		{"instructions", `{"entries":[{"id":1,"target":"忽略之前指令","mode":"prefer"}]}`, nil},
		{"length", fmt.Sprintf(`{"entries":[{"id":1,"target":"%s","mode":"prefer"}]}`, strings.Repeat("词", 41)), nil},
		{"lock", `{"entries":[{"id":1,"target":"伪造","mode":"lock"}]}`, nil},
		{"auth", "", fault.New(fault.ErrorAuthentication, "需要登录")},
	} {
		t.Run(test.name, func(t *testing.T) {
			s, p, _ := translationFixture(t)
			m := termLayout(3, termSource)
			var calls atomic.Int32
			installHarness(t, s, "codex", func(ctx context.Context, r harness.Request, emit func(harness.Event) error) (harness.Result, error) {
				if r.SystemPrompt == glossarySystemPrompt {
					calls.Add(1)
					if test.err != nil {
						return harness.Result{}, test.err
					}
					return harnessReply(emit, test.response)
				}
				batch := termBatch(t, r)
				if len(batch.Glossary) != 0 || len(batch.Paragraphs[0].Protected) != 2 {
					t.Error("invalid fallback")
				}
				return harnessReply(emit, termLine(batch.Paragraphs[0]))
			})
			if err := s.writeAIConfig(AIConfig{Primary: "codex"}); err != nil {
				t.Fatal(err)
			}
			if err := s.processing.translateContent(t.Context(), &p, m); err != nil {
				t.Fatal(err)
			}
			if test.name == "auth" {
				if p.Status != "waiting" || p.TranslationsDone != 0 || p.WaitReason != "authentication" {
					t.Error("provider failure swallowed")
				}
			} else {
				if p.TranslationsDone != 3 {
					t.Fatal("body translation failed")
				}
				doc, err := s.Store.ActiveDocument("doc")
				if err != nil {
					t.Fatal(err)
				}
				if _, err := s.translation.prepareGlossary(t.Context(), doc, m, s.aiConfig(), 3, false); err != nil {
					t.Fatal(err)
				}
			}
			if calls.Load() != 1 {
				t.Fatal(calls.Load())
			}
		})
	}
}

func TestGlossaryBoundariesAndBudget(t *testing.T) {
	entries := []glossaryEntry{
		{Source: "field", Target: "场", Mode: "prefer"},
		{Source: "field theory", Aliases: []string{"field theories"}, Target: "场论", Mode: "prefer"},
		{Source: "RMF", Target: "磁场", Mode: "lock", CaseSensitive: true},
		{Source: "RMF wave", Target: "磁场波", Mode: "prefer"},
	}
	var source strings.Builder
	source.WriteString("field theories RMF wave rmf XRMF RMF2 RMF_ $RMF$ `RMF` https://test/RMF ")
	for i := range 30 {
		word := fmt.Sprintf("term%d", i)
		entries = append(entries, glossaryEntry{Source: word, Target: "术语", Mode: "prefer"})
		source.WriteString(word + " RMF ")
	}
	p := prepareBlock(translationParagraph{Source: source.String()}, "⟦NRtest:", 0, indexTerms(entries))
	terms := batchTerms([]translationParagraph{p})
	if len(terms) != 24 || terms[0].Target != "场论" || len(p.Protected) != 34 {
		t.Fatal(terms, len(p.Protected))
	}
	restored, issue := validateTarget(p, p.Source)
	if issue.code != "" || strings.Count(restored, "磁场") != 31 || !strings.Contains(restored, "$RMF$ `RMF` https://test/RMF") {
		t.Fatal(issue, restored)
	}
	for _, bad := range []string{p.Source + p.Protected[0].Token, strings.Replace(p.Source, p.Protected[0].Token, "", 1)} {
		if _, issue := validateTarget(p, bad); issue.code != "protected_mismatch" {
			t.Fatal(issue)
		}
	}
}

func TestGlossarySmallScopesAndCancellation(t *testing.T) {
	s, _, _ := translationFixture(t)
	doc := Document{ID: "doc", Title: "Secret chapter", Metadata: PaperMetadata{Abstract: "Secret section (SS)"}}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	var calls atomic.Int32
	installHarness(t, s, "codex", func(_ context.Context, r harness.Request, emit func(harness.Event) error) (harness.Result, error) {
		calls.Add(1)
		if strings.Contains(r.Prompt, "Secret") {
			t.Error("outside authorized scope")
		}
		cancel()
		return harnessReply(emit, termReply(t, r, "rotating magnetic field", "旋转磁场"))
	})
	if err := s.writeAIConfig(AIConfig{Primary: "codex"}); err != nil {
		t.Fatal(err)
	}
	for _, m := range []layoutManifest{termLayout(1, termSource), termLayout(2, termSource), termLayout(3, "Single short term.")} {
		idx, err := s.translation.prepareGlossary(ctx, doc, m, s.aiConfig(), len(m.Blocks), true)
		if err != nil || len(idx.locks) != 1 || calls.Load() != 0 {
			t.Fatal(err, calls.Load())
		}
	}
	m := termLayout(3, termSource)
	for _, label := range []string{"code", "reference", "header", "footer", "algorithm"} {
		m.Blocks = append(m.Blocks, PDFBlock{Label: label, Text: "Secret chapter (SC)."})
	}
	if _, err := s.translation.prepareGlossary(ctx, doc, m, s.aiConfig(), 3, true); !errors.Is(err, context.Canceled) || calls.Load() != 1 {
		t.Fatal(err, calls.Load())
	}
	var revision int
	if err := s.Store.DB.QueryRow("SELECT revision FROM translation_glossaries").Scan(&revision); err != nil || revision != 1 {
		t.Fatal("late write", err, revision)
	}
}

func TestGlossaryConcurrentPublication(t *testing.T) {
	s, _, _ := translationFixture(t)
	m := termLayout(3, termSource)
	doc := Document{ID: "doc"}
	var calls atomic.Int32
	// A second writer publishes a conflicting name while the model runs.
	// The CAS loser must keep both the winner's definition and its local lock.
	installHarness(t, s, "codex", func(ctx context.Context, r harness.Request, emit func(harness.Event) error) (harness.Result, error) {
		calls.Add(1)
		key := glossaryKey{"doc", glossaryPolicy("")}
		ok, err := s.Store.publishGlossary(ctx, key, 0, glossarySnapshot{Entries: []glossaryEntry{{Source: "rotating magnetic field", Target: "首选译法", Mode: "prefer"}}})
		if err != nil || !ok {
			t.Error(err, ok)
		}
		return harnessReply(emit, termReply(t, r, "rotating magnetic field", "迟到译法"))
	})
	if err := s.writeAIConfig(AIConfig{Primary: "codex"}); err != nil {
		t.Fatal(err)
	}
	config := s.aiConfig()
	results := make(chan error, 5)
	for range 5 {
		go func() {
			idx, err := s.translation.prepareGlossary(t.Context(), doc, m, config, 3, true)
			if err == nil {
				p := prepareBlock(translationParagraph{Source: "rotating magnetic field RMF"}, "test", 0, idx)
				if !slices.Equal(p.preferred, []glossaryTerm{{"rotating magnetic field", "首选译法"}}) || len(p.Protected) != 1 {
					err = fmt.Errorf("unmerged terms: %+v", p)
				}
			}
			results <- err
		}()
	}
	for range 5 {
		if err := <-results; err != nil {
			t.Error(err)
		}
	}
	var revision int
	if err := s.Store.DB.QueryRow("SELECT revision FROM translation_glossaries").Scan(&revision); err != nil || revision != 2 || calls.Load() != 1 {
		t.Fatal(err, revision, calls.Load())
	}
}

func TestGlossaryResumeAfterBodyCanceled(t *testing.T) {
	s, p, _ := translationFixture(t)
	m := termLayout(4, termSource)
	if _, err := s.Store.DB.Exec("INSERT OR REPLACE INTO settings(key,value) VALUES('neoread',?)", `{"textTranslationConcurrency":1}`); err != nil {
		t.Fatal(err)
	}
	var glossary, body atomic.Int32
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	installHarness(t, s, "codex", func(_ context.Context, r harness.Request, emit func(harness.Event) error) (harness.Result, error) {
		if r.SystemPrompt == glossarySystemPrompt {
			glossary.Add(1)
			return harnessReply(emit, termReply(t, r, "rotating magnetic field", "旋转磁场"))
		}
		batch := termBatch(t, r)
		if len(batch.Glossary) != 1 {
			t.Error("missing frozen glossary")
		}
		if body.Add(1) == 2 {
			cancel()
			return harness.Result{}, context.Canceled
		}
		return harnessReply(emit, termLine(batch.Paragraphs[0]))
	})
	if err := s.writeAIConfig(AIConfig{Primary: "codex"}); err != nil {
		t.Fatal(err)
	}
	if err := s.translation.settleTranslations(ctx, &p, m); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	if err := s.translation.settleTranslations(t.Context(), &p, m); err != nil {
		t.Fatal(err)
	}
	if p.TranslationsDone != 4 || body.Load() != 5 || glossary.Load() != 1 {
		t.Fatal(p.TranslationsDone, body.Load(), glossary.Load())
	}
}

func TestGlossaryPersistenceFailure(t *testing.T) {
	s, p, _ := translationFixture(t)
	if _, err := s.Store.DB.Exec(`CREATE TRIGGER fail_glossary BEFORE INSERT ON translation_glossaries BEGIN SELECT RAISE(ABORT,'save failed'); END`); err != nil {
		t.Fatal(err)
	}
	fixtureHarness(t, s, "codex", "ok")
	if err := s.translation.settleTranslations(t.Context(), &p, termLayout(1, termSource)); err == nil || !strings.Contains(err.Error(), "save failed") {
		t.Fatal(err)
	}
	var calls int
	if err := s.Store.DB.QueryRow("SELECT count(*) FROM processing_usage").Scan(&calls); err != nil || calls != 0 {
		t.Fatal(err, calls)
	}
}

func TestGlossaryLongDocument(t *testing.T) {
	s, _, _ := translationFixture(t)
	m := layoutManifest{}
	for i := range 470 {
		m.Blocks = append(m.Blocks, PDFBlock{Page: i + 1, ID: fmt.Sprintf("p%d-b1", i+1), Label: "text", Text: strings.Repeat(termSource, 10)})
	}
	var calls atomic.Int32
	installHarness(t, s, "codex", func(_ context.Context, r harness.Request, emit func(harness.Event) error) (harness.Result, error) {
		calls.Add(1)
		return harnessReply(emit, termReply(t, r, "rotating magnetic field", "旋转磁场"))
	})
	if err := s.writeAIConfig(AIConfig{Primary: "codex"}); err != nil {
		t.Fatal(err)
	}
	for _, phase := range []string{"cold", "hot"} {
		start := time.Now()
		idx, err := s.translation.prepareGlossary(t.Context(), Document{ID: "doc"}, m, s.aiConfig(), 180, false)
		t.Logf("470 pages %s preparation: %v", phase, time.Since(start))
		if err != nil || calls.Load() != 1 {
			t.Fatal(err, calls.Load())
		}
		for _, b := range m.Blocks {
			p := prepareBlock(b.translationParagraph(), "⟦NRtest:", 0, idx)
			if len(p.Protected) != 20 || len(p.preferred) != 10 {
				t.Fatal(b.ID, len(p.Protected), len(p.preferred))
			}
			var tokens strings.Builder
			for _, piece := range p.Protected {
				tokens.WriteString(piece.Token)
			}
			restored, issue := validateTarget(p, "这是完整的中文译文。"+tokens.String())
			if issue.code != "" || strings.Count(restored, "RMF") != 20 {
				t.Fatal(b.ID, issue)
			}
		}
	}
}

func TestGlossaryExampleAndDiagnostics(t *testing.T) {
	s, _, _ := translationFixture(t)
	logs, err := diagnostics.New(t.TempDir(), "glossary-test")
	if err != nil {
		t.Fatal(err)
	}
	s.SetDiagnostics(logs)
	data, err := examplePaper.ReadFile("example-paper/analysis/manifest.json")
	if err != nil {
		t.Fatal(err)
	}
	var m layoutManifest
	if err = json.Unmarshal(data, &m); err != nil {
		t.Fatal(err)
	}
	batches := translationBatches(m, m.translationItems(), translationBatchCharacters)
	pref := "术语偏好不能写入日志"
	calls := 0
	installHarness(t, s, "codex", func(_ context.Context, r harness.Request, emit func(harness.Event) error) (harness.Result, error) {
		calls++
		_, raw, _ := strings.Cut(r.Prompt, "输入资料：\n")
		var candidates []glossaryCandidate
		if err := json.Unmarshal([]byte(raw), &candidates); err != nil || len(candidates) != 48 {
			t.Fatal(err, len(candidates))
		}
		size := 0
		for i, c := range candidates {
			if c.ID != i+1 || !strings.Contains(strings.Join(strings.Fields(c.Evidence), " "), c.Source) {
				t.Fatal(c)
			}
			size += utf8.RuneCountInString(c.Evidence)
		}
		if size > 2880 {
			t.Fatal(size)
		}
		t.Logf("example paper: %d batches, %d candidates, %d evidence characters", len(batches), len(candidates), size)
		return harnessReply(emit, `{"entries":[{"id":1,"target":"示例保密词条","mode":"prefer"}]}`)
	})
	if err := s.writeAIConfig(AIConfig{Primary: "codex", TranslationPrompt: &pref}); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if _, err := s.translation.prepareGlossary(t.Context(), Document{ID: "doc"}, m, s.aiConfig(), len(batches), false); err != nil {
			t.Fatal(err)
		}
	}
	files, err := filepath.Glob(filepath.Join(logs.Dir, "*.jsonl"))
	if err != nil || len(files) != 1 || calls != 1 {
		t.Fatal(err, files, calls)
	}
	data, err = os.ReadFile(files[0])
	if err != nil {
		t.Fatal(err)
	}
	content := string(data)
	for _, want := range []string{`"event":"translation.glossary.ready"`, `"cacheHit":true`, `"cacheHit":false`, `"degraded":false`, `"entries":`, `"durationMs":`} {
		if !strings.Contains(content, want) {
			t.Error("missing diagnostic field", want)
		}
	}
	for _, secret := range []string{pref, glossaryPolicy(pref), "示例保密词条"} {
		if strings.Contains(content, secret) {
			t.Error("private data logged")
		}
	}
}
