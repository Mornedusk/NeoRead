package neoread

import (
	"encoding/json"
	"reflect"
	"sync"
	"testing"
	"time"
)

func TestTelemetrySingleSlotHandoffs(t *testing.T) {
	var stage *stageTelemetry
	at := time.Unix(100, 0)
	observe(&stage, 0, true, true, at)
	for done := 1; done <= 12; done++ {
		at = at.Add(250 * time.Millisecond)
		observe(&stage, done, false, true, at)
		at = at.Add(time.Millisecond)
		observe(&stage, done, true, true, at)
	}
	got := stage.project(at)
	if got.AverageRate != 4 || got.CurrentRate != 4 || got.PeakRate != 4 {
		t.Fatalf("single-slot rates after handoffs: average %v, current %v, peak %v; want 4 blocks/s", got.AverageRate, got.CurrentRate, got.PeakRate)
	}
}

func TestTelemetryGrowingBookAndLongBlock(t *testing.T) {
	var tracker processingTelemetry
	at := time.Unix(100, 0)
	p := Processing{ConversionsTotal: 998, Converting: &ProcessingStage{Status: "running"}}
	tracker.record(p, at)
	run := tracker.Vision.RunID
	for i := 1; i <= 998; i++ {
		at = at.Add(100 * time.Millisecond)
		p.ConversionsDone = i
		tracker.record(p, at)
	}
	busy := tracker.snapshot(at, false).Vision
	slow := tracker.snapshot(at.Add(15*time.Second), false).Vision
	if busy.CurrentRate == 0 || slow.CurrentRate != 0 || slow.ElapsedMs != 114800 || !reflect.DeepEqual(busy.Samples, slow.Samples) {
		t.Fatal("idle window erased history")
	}
	at = at.Add(15 * time.Second)
	p.Converting.Status = "waiting"
	tracker.record(p, at)
	waiting := tracker.snapshot(at, false).Vision
	at = at.Add(time.Hour)
	p.ConversionsTotal = 2168
	p.LayoutRevision = "ocr"
	p.Converting.Status = "running"
	tracker.record(p, at)
	if waiting.TotalFinalized || waiting.ElapsedMs != tracker.Vision.ElapsedMs || tracker.Vision.RunID != run {
		t.Fatal("batch wait reset telemetry")
	}
	for i := 999; i <= 2167; i++ {
		at = at.Add(time.Second)
		p.ConversionsDone = i
		tracker.record(p, at)
	}
	p.Converting.Status = "complete"
	tracker.record(p, at)
	end := tracker.snapshot(at, true).Vision
	if end.RunID != run || len(end.Samples) != 96 || end.Samples[0].Done != 0 || end.Samples[95].Done != 2167 || end.ElapsedMs != 1283800 || end.AverageRate != 2167/1283.8 || end.PeakRate < 10 || end.CurrentRate != 0 || !end.TotalFinalized {
		t.Fatalf("wrong final telemetry %+v", end)
	}
	if !reflect.DeepEqual(end, tracker.snapshot(at.Add(time.Hour), true).Vision) {
		t.Fatal("terminal drift")
	}
}

func TestTelemetryBookConversionSeal(t *testing.T) {
	s, p, m := formulaFixture(t)
	if _, err := s.Store.DB.Exec("UPDATE documents SET by_chapter=1 WHERE id='doc'"); err != nil {
		t.Fatal(err)
	}
	if err := s.Store.queueBookLayout(); err != nil {
		t.Fatal(err)
	}
	view := func() processingView {
		t.Helper()
		v, err := s.processing.processingViews()
		if err != nil || len(v) != 1 {
			t.Fatalf("views %v %v", v, err)
		}
		return v[0]
	}
	for i, b := range m.Blocks {
		if code, message := s.processing.enqueueConversion("doc", b.ID); code != 202 {
			t.Fatal(code, message)
		}
		p = view().Processing
		if p.ConversionsTotal != i+1 || p.Converting.Status != "queued" {
			t.Fatal(p)
		}
		_, _, claim, ok := s.processing.claimForTest(t)
		if !ok {
			t.Fatal("missing claim")
		}
		if err := s.processing.conversionReady("doc", claim); err != nil {
			t.Fatal(err)
		}
		row := claim.TranslationBlock
		row.Status = "complete"
		if i == 1 {
			row.Status = "failed"
		}
		if err := s.processing.finishConversion("doc", claim, row); err != nil {
			t.Fatal(err)
		}
		v := view()
		if v.Converting.Status != "waiting" || v.Telemetry.Vision.TotalFinalized {
			t.Fatalf("premature completion %+v", v)
		}
	}
	before := view().Telemetry.Vision
	s.processing.finishBookLayout("doc", "complete", bookLayoutProgress{PagesDone: 600, PagesTotal: 600})
	v := view()
	if v.Converting.Status != "complete" || v.Converting.Detail != "部分内容识别失败" || v.ConversionsDone != 1 || v.ConversionsFailed != 1 || v.ConversionsTotal != 2 || !v.Telemetry.Vision.TotalFinalized || v.Telemetry.Vision.RunID != before.RunID || v.Telemetry.Vision.CurrentRate != 0 {
		t.Fatalf("seal %+v", v)
	}
}

func TestTelemetryConcurrentStagesAndRestart(t *testing.T) {
	s, p, m := formulaFixture(t)
	p.Enabled = true
	p.Phase = "translating"
	p.Status = "running"
	p.Translating = &ProcessingStage{Status: "running"}
	p.Converting = &ProcessingStage{Status: "running"}
	if err := s.Store.saveProcessing(p); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for _, op := range []processingUpdate{translationProgress, conversionProgress} {
		wg.Go(func() {
			q := p
			for i := 1; i <= 30; i++ {
				q.TranslationsDone, q.ConversionsDone = i, i
				if err := s.Store.updateProcessing(q, op); err != nil {
					t.Error(err)
					return
				}
			}
		})
	}
	wg.Go(func() {
		for i := 0; i <= 30; i++ {
			s.Store.recordLayout("doc", i, true, true)
		}
	})
	wg.Go(func() {
		for range 30 {
			v, err := s.processing.processingViews()
			if err != nil {
				t.Error(err)
				return
			}
			if _, err = json.Marshal(v); err != nil {
				t.Error(err)
			}
		}
	})
	wg.Wait()
	old := s.Store.telemetry["doc"].snapshot(time.Now(), true)
	for _, stage := range []*stageTelemetry{old.Layout, old.Vision, old.Translation} {
		if stage == nil || stage.completed != 30 {
			t.Fatalf("lost progress %+v", stage)
		}
	}
	if err := s.translation.queueRetranslation(p, m, translationRunOptions{}); err != nil {
		t.Fatal(err)
	}
	s.Store.recordLayout("doc", 0, true, false)
	next := s.Store.telemetry["doc"]
	if next.Layout.RunID == old.Layout.RunID || next.Vision != nil || next.Translation != nil {
		t.Fatal("explicit reparse retained old clocks")
	}
}

func TestTelemetryScopedTranslationAndPause(t *testing.T) {
	s, p, _ := formulaFixture(t)
	p.Enabled = true
	p.Status, p.Phase = "running", "translating"
	p.TranslationBlocks = []string{"p1-b2"}
	p.Translating = &ProcessingStage{Status: "running"}
	p.TranslationsDone = 0
	if err := s.Store.saveProcessing(p); err != nil {
		t.Fatal(err)
	}
	first := s.Store.telemetry["doc"].Translation.RunID
	p.TranslationsDone = 1
	for _, status := range []string{"running", "queued", "running", "complete"} {
		p.Status = status
		if status == "complete" {
			p.Translating = &ProcessingStage{Status: "complete"}
		}
		if err := s.Store.updateProcessing(p, translationProgress); err != nil {
			t.Fatal(err)
		}
	}
	tr := s.Store.telemetry["doc"].Translation
	if tr.RunID != first || tr.completed != 1 || tr.CurrentRate != 0 {
		t.Fatalf("counted outside scope %+v", tr)
	}
	if _, err := s.translation.submitTranslation(translationRequest{document: "doc", block: "p1-b2", replace: true}); err != nil {
		t.Fatal(err)
	}
	p.Status = "running"
	if err := s.Store.updateProcessing(p, translationProgress); err != nil {
		t.Fatal(err)
	}
	if s.Store.telemetry["doc"].Translation.RunID == first {
		t.Fatal("explicit retranslation reused generation")
	}
}

func TestTelemetryRetainsWaitingBookAtCapacity(t *testing.T) {
	var store Store
	at := time.Unix(100, 0)
	waiting := &processingTelemetry{waiting: true}
	observe(&waiting.Vision, 0, true, false, at)
	observe(&waiting.Vision, 1, false, false, at.Add(time.Second))
	store.editTelemetry("waiting", func(t *processingTelemetry) { *t = *waiting })
	for range 256 {
		store.editTelemetry(id(), func(t *processingTelemetry) { t.Translation = &stageTelemetry{finished: true} })
	}
	if len(store.telemetry) != 128 || store.telemetry["waiting"] == nil {
		t.Fatal("unexpected eviction")
	}
}
