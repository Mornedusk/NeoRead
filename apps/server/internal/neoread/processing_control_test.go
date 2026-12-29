package neoread

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
)

func controlRequest(t *testing.T, s *Server, stage, action string) processingView {
	t.Helper()
	s.Token = "test-secret"
	w := request(t, s, "POST", "/api/documents/doc/processing/control", strings.NewReader(jsonText(map[string]string{"stage": stage, "action": action})))
	var v processingView
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &v) != nil || v.DocumentID != "doc" {
		t.Fatal(stage, action, w.Code, w.Body.String())
	}
	return v
}

func TestStageRegistryIsolation(t *testing.T) {
	s, _ := processingFixture(t)
	chat, finish, err := s.beginDocumentTask(t.Context(), "doc")
	if err != nil {
		t.Fatal(err)
	}
	defer finish()
	stages := []string{stageLayout, stageVision, stageTranslation}
	var r stageRegistry
	for _, target := range stages {
		t.Run(target, func(t *testing.T) {
			work, end, err := s.beginDocumentTask(t.Context(), "doc")
			if err != nil {
				t.Fatal(err)
			}
			defer end()
			leases := map[string]context.Context{}
			for _, stage := range stages {
				ctx, release := r.register("doc", stage, work)
				defer release()
				leases[stage] = ctx
			}
			other, release := r.register("other", target, work)
			second, done := r.register("doc", target, work)
			if r.cancel("doc", target) != 2 || r.cancel("doc", target) != 0 || chat.Err() != nil || other.Err() != nil || second.Err() == nil {
				t.Fatal(target)
			}
			for stage, ctx := range leases {
				if (ctx.Err() != nil) != (target == stage) {
					t.Fatal(stage, target)
				}
			}
			if work.Err() != nil {
				t.Fatal("stage canceled its parent")
			}
			if other.Err() != nil {
				t.Fatal("other document canceled")
			}
			release()
			done()
		})
	}
}

func TestProcessingControlValidation(t *testing.T) {
	s, _ := processingFixture(t)
	s.Token = "test-secret"
	for _, tc := range []struct {
		doc, stage, action string
		want               int
	}{
		{"doc", "", "pause", 400}, {"doc", "text", "pause", 400}, {"doc", "vision", "start", 400}, {"missing", "all", "resume", 404},
	} {
		w := request(t, s, "POST", "/api/documents/"+tc.doc+"/processing/control", strings.NewReader(jsonText(map[string]string{"stage": tc.stage, "action": tc.action})))
		if w.Code != tc.want {
			t.Fatal(tc, w.Code, w.Body.String())
		}
	}
}

func TestProcessingControlLayout(t *testing.T) {
	for _, kind := range []string{"learning", "reparsing", "chapter"} {
		t.Run(kind, func(t *testing.T) {
			s, p := processingFixture(t)
			limit := 37
			p.PagesDone, p.PagesTotal, p.AutoTranslateMaxPages = 120, 470, &limit
			if kind == "reparsing" {
				p.Reparsing, p.Retranslating, p.Phase = true, true, "translating"
			}
			if kind == "chapter" {
				p.Chapter = &PageRange{111, 190}
			}
			if err := s.Store.saveProcessing(p); err != nil {
				t.Fatal(err)
			}
			_, ctx, task, err := s.processing.queue.claim(t.Context(), p.Phase)
			if err != nil {
				t.Fatal(err)
			}
			go func() {
				<-ctx.Done()
				stale := p
				stale.Status = "failed"
				_ = s.Store.updateProcessing(stale, reparseLayoutProgress)
				s.processing.queue.finish("doc", task)
			}()
			v := controlRequest(t, s, stageLayout, "pause")
			if v.Status != "paused" || v.Detail != "版面解析已暂停" || !v.isPaused(stageLayout) || ctx.Err() == nil {
				t.Fatal(v)
			}
			stopped, cancel := context.WithCancel(t.Context())
			cancel()
			s.StartProcessing(stopped)()
			if v = processingSnapshot(t, s); v.Status != "paused" || !v.isPaused(stageLayout) {
				t.Fatal(v)
			}
			v = controlRequest(t, s, stageLayout, "resume")
			if v.Status != "queued" || v.Paused != nil || v.PagesDone != 120 || v.PagesTotal != 470 || v.Reparsing != p.Reparsing || v.Retranslating != p.Retranslating || jsonText(v.Chapter) != jsonText(p.Chapter) || v.AutoTranslateMaxPages == nil || *v.AutoTranslateMaxPages != limit {
				t.Fatal(v)
			}
			p.Status = "failed"
			if err = s.Store.saveProcessing(p); err != nil {
				t.Fatal(err)
			}
			if v = controlRequest(t, s, stageLayout, "retry"); v.Status != "queued" || v.PagesDone != 120 {
				t.Fatal(v)
			}
		})
	}
}

func TestProcessingControlTranslation(t *testing.T) {
	for _, status := range []string{"queued", "running", "ocr", "configuration"} {
		for _, scope := range []string{"", "chapter", "paragraph"} {
			t.Run(status+"/"+scope, func(t *testing.T) {
				s, p := processingFixture(t)
				p.Phase, p.Status = "translating", status
				if status == "ocr" || status == "configuration" {
					p.Status, p.WaitReason = "waiting", status
				}
				p.Translating = &ProcessingStage{Status: p.Status}
				if scope != "" {
					p.TranslationScopeKind, p.TranslationBlocks = scope, []string{"p1-b1"}
					p.Enabled, p.ManualTranslation = false, true
				}
				if scope == "chapter" {
					p.Chapter = &PageRange{1, 2}
				}
				if err := s.Store.saveProcessing(p); err != nil {
					t.Fatal(err)
				}
				if _, err := s.Store.DB.Exec("UPDATE documents SET by_chapter=1; INSERT INTO book_layout_jobs(document_id,status,pages_total) VALUES('doc','running',470)"); err != nil {
					t.Fatal(err)
				}
				layout, end := s.processing.queue.stages.register("doc", stageLayout, t.Context())
				defer end()
				vision, release := s.processing.queue.stages.register("doc", stageVision, t.Context())
				defer release()
				v := controlRequest(t, s, stageTranslation, "pause")
				if v.Status != "paused" || !v.isPaused(stageTranslation) || v.Detail != "翻译已暂停" || v.Translating.Status != "paused" || v.BookLayout.Status != "running" || layout.Err() != nil || vision.Err() != nil {
					t.Fatal(v)
				}
				s.processing.queue.wakeProcessing()
				stale := p
				stale.Status = "complete"
				if err := s.Store.updateProcessing(stale, translationProgress); err != nil {
					t.Fatal(err)
				}
				if _, _, task, err := s.processing.queue.claim(t.Context(), "translating"); err == nil {
					s.processing.queue.finish("doc", task)
					t.Fatal("paused work claimed")
				}
				v = controlRequest(t, s, stageTranslation, "resume")
				if v.Status != "queued" || v.Translating.Status != "queued" || v.WaitReason != "" || v.Paused != nil || v.ManualTranslation != p.ManualTranslation || v.Enabled != p.Enabled || v.TranslationScopeKind != scope || jsonText(p.TranslationBlocks) != jsonText(v.TranslationBlocks) || jsonText(p.Chapter) != jsonText(v.Chapter) {
					t.Fatal(v)
				}
				p.Status, p.Translating.Status = "failed", "failed"
				if err := s.Store.saveProcessing(p); err != nil {
					t.Fatal(err)
				}
				if v = controlRequest(t, s, stageTranslation, "retry"); v.Status != "queued" || v.Enabled != p.Enabled || v.TranslationScopeKind != scope {
					t.Fatal(v)
				}
			})
		}
	}
}
func TestProcessingControlAllSurvivesRestart(t *testing.T) {
	s, _ := poolFixture(t, false, 1, 2)
	if _, err := s.Store.DB.Exec("UPDATE documents SET by_chapter=1; INSERT INTO book_layout_jobs(document_id,status,pages_done,pages_total) VALUES('doc','running',30,470)"); err != nil {
		t.Fatal(err)
	}
	p, err := s.Store.processing("doc")
	if err != nil {
		t.Fatal(err)
	}
	p.Phase, p.Status, p.Enabled = "translating", "queued", true
	p.Translating = &ProcessingStage{Status: "queued"}
	if err = s.Store.saveProcessing(p); err != nil {
		t.Fatal(err)
	}
	_, _, claim, ok := s.processing.claimForTest(t)
	if !ok {
		t.Fatal("no claim")
	}
	l, end := s.processing.queue.stages.register("doc", stageLayout, t.Context())
	defer end()
	v := controlRequest(t, s, "all", "pause")
	check := func(v processingView) {
		t.Helper()
		if v.BookLayout == nil || v.BookLayout.Status != "paused" || v.BookLayout.PagesDone != 30 || v.Paused == nil || *v.Paused != (ProcessingPause{true, true, true}) || v.Status != "paused" || v.Converting.Status != "paused" || v.Telemetry == nil {
			t.Fatal(v, v.BookLayout, v.Paused)
		}
	}
	check(v)
	if l.Err() == nil || claim.ctx.Err() == nil {
		t.Fatal("active leases survived")
	}
	s.processing.finishBookLayout("doc", "queued", bookLayoutProgress{})
	if err = s.processing.prioritizeBookLayout("doc"); err != nil {
		t.Fatal(err)
	}
	s.processing.runBookLayoutBatch(t.Context(), "doc")
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	s.StartProcessing(ctx)()
	check(processingSnapshot(t, s))
	if _, _, _, ok = s.processing.claimForTest(t); ok {
		t.Fatal("vision ran")
	}
	v = controlRequest(t, s, "all", "resume")
	if v.Paused != nil || v.Status != "queued" || v.BookLayout.Status != "queued" || v.Converting.Status != "queued" || v.Telemetry == nil {
		t.Fatal(v)
	}
	s.processing.finishBookLayout("doc", "failed", bookLayoutProgress{})
	if v = controlRequest(t, s, stageLayout, "retry"); v.BookLayout.Status != "queued" {
		t.Fatal(v.BookLayout)
	}
}
func TestProcessingControlDoesNotStartManualTranslation(t *testing.T) {
	s, p := processingFixture(t)
	p.Phase, p.Status, p.ManualTranslation, p.Enabled = "translating", "paused", true, false
	p.Translating = &ProcessingStage{Status: "paused", Detail: "等待手动翻译"}
	if err := s.Store.saveProcessing(p); err != nil {
		t.Fatal(err)
	}
	for _, a := range []string{"pause", "resume", "retry"} {
		if v := controlRequest(t, s, "all", a); v.Enabled || v.Status != "paused" || v.Paused != nil || !v.ManualTranslation {
			t.Fatal(v)
		}
	}
}
func TestProcessingLegacyPause(t *testing.T) {
	s, _ := processingFixture(t)
	if _, err := s.Store.DB.Exec(`UPDATE document_processing SET phase='translating',status='paused',body='{"documentId":"doc","phase":"translating","status":"paused","conversionsPaused":true,"enabled":false}'`); err != nil {
		t.Fatal(err)
	}
	p, err := s.Store.processing("doc")
	if err != nil || !p.isPaused(stageVision) || !p.isPaused(stageTranslation) {
		t.Fatal(p, err)
	}
	if err = s.Store.saveProcessing(p); err != nil {
		t.Fatal(err)
	}
	var body string
	if err = s.Store.DB.QueryRow("SELECT body FROM document_processing").Scan(&body); err != nil || strings.Contains(body, "conversionsPaused") || !strings.Contains(body, `"vision":true`) {
		t.Fatal(body, err)
	}
	if v := controlRequest(t, s, stageTranslation, "resume"); !v.Enabled || !v.isPaused(stageVision) || v.isPaused(stageTranslation) {
		t.Fatal(v)
	}
}

func TestProcessingControlVisionRetry(t *testing.T) {
	s, m := poolFixture(t, false, 1, 2)
	if _, err := s.Store.DB.Exec("UPDATE translations SET status='failed',body=json_set(body,'$.status','failed') WHERE document_id='doc' AND block_id=?", m.Blocks[0].ID); err != nil {
		t.Fatal(err)
	}
	if err := s.processing.recoverDocumentConversions("doc"); err != nil {
		t.Fatal(err)
	}
	v := controlRequest(t, s, stageVision, "pause")
	if !v.isPaused(stageVision) || v.ConversionsFailed != 1 {
		t.Fatal(v)
	}
	if v = controlRequest(t, s, stageVision, "resume"); v.Paused != nil || v.ConversionsFailed != 1 {
		t.Fatal(v)
	}
	if v = controlRequest(t, s, stageVision, "retry"); v.ConversionsFailed != 0 || conversionStatus(t, s, m.Blocks[0]).Status != "pending" {
		t.Fatal(v)
	}
}
