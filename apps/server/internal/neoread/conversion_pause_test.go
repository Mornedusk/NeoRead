package neoread

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"neoread.local/server/internal/vision"
)

func TestConversionPauseReleasesSlotsAndResumesRemainingCrops(t *testing.T) {
	s, m := poolFixture(t, false, 1, 2, 3)
	first := m.Blocks[0]
	// The second document sorts after all of doc's crops.
	if _, err := s.Store.DB.Exec("INSERT INTO documents(id,type,title,author,size,created_at,last_opened_at) VALUES('other','pdf','other','',1,?,?)", now(), now()); err != nil {
		t.Fatal(err)
	}
	if err := s.Store.saveProcessing(initialProcessing("other")); err != nil {
		t.Fatal(err)
	}
	dir := s.analysisDir("other")
	if err := os.MkdirAll(filepath.Join(dir, "assets"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, first.Image), []byte("other"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "manifest.json"), []byte(jsonText(layoutManifest{Pages: 1, Blocks: m.Blocks[:1]})), 0600); err != nil {
		t.Fatal(err)
	}
	if err := s.processing.recoverDocumentConversions("other"); err != nil {
		t.Fatal(err)
	}
	chat, finish, err := s.beginDocumentTask(t.Context(), "doc")
	if err != nil {
		t.Fatal(err)
	}
	defer finish()
	if err = s.Store.updateProcessing(Processing{DocumentID: "doc", Status: "running", Detail: "翻译中"}, translationProgress); err != nil {
		t.Fatal(err)
	}
	var firstCalls atomic.Int32
	started := make(chan struct{}, 2)
	resume := make(chan struct{})
	s.processing.vision = slottedRecognizer{vision.FromInference(func(ctx context.Context, _ string, crop []byte, ready func()) (string, error) {
		ready()
		switch string(crop) {
		case first.ID:
			firstCalls.Add(1)
			return "x", nil
		case "other":
			return "y", nil
		}
		select {
		case <-resume:
			return "z", nil
		default:
		}
		select {
		case started <- struct{}{}:
		case <-ctx.Done():
		}
		<-ctx.Done()
		ready() // Late readiness and a late result must not revive the canceled claim.
		return "late", nil
	}), 2}
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	stopped := make(chan struct{})
	go func() { defer close(stopped); s.processing.conversionWorker(ctx) }()
	defer func() { cancel(); <-stopped }()
	for range 2 {
		select {
		case <-started:
		case <-ctx.Done():
			t.Fatal("both slots must be occupied by doc", ctx.Err())
		}
	}
	saved := conversionStatus(t, s, first)
	p := controlRequest(t, s, stageVision, "pause").Processing
	if !p.isPaused(stageVision) || p.Converting == nil || p.Converting.Status != "paused" || p.Converting.Detail != "识别已暂停" || p.ConversionsDone != 1 {
		t.Fatal(p, p.Converting)
	}
	waitFor := func(doc, status string) Processing {
		t.Helper()
		for {
			p, err := s.Store.processing(doc)
			if err != nil {
				t.Fatal(err)
			}
			c, ok := s.processing.counts.Load(doc)
			if ok && c.(conversionTotals).running == 0 && p.Converting != nil && p.Converting.Status == status {
				return p
			}
			select {
			case <-ctx.Done():
				t.Fatal(doc, p, p.Converting)
			case <-time.After(5 * time.Millisecond):
			}
		}
	}
	if other := waitFor("other", "complete"); other.ConversionsDone != 1 {
		t.Fatal(other)
	}
	p = waitFor("doc", "paused")
	if !p.isPaused(stageVision) || p.Status != "running" || p.Translating == nil || p.Translating.Status != "running" || chat.Err() != nil {
		t.Fatal(p, p.Translating, chat.Err())
	}
	for _, b := range m.Blocks[1:] {
		if row := conversionStatus(t, s, b); row.Status != "pending" || row.FormulaMarkdown != "" {
			t.Fatal(row)
		}
	}
	close(resume)
	p = controlRequest(t, s, stageVision, "resume").Processing
	if p.isPaused(stageVision) || p.Converting == nil || p.Converting.Status != "queued" || p.Converting.Detail != "等待本地识别" {
		t.Fatal(p, p.Converting)
	}
	p = waitFor("doc", "complete")
	if p.isPaused(stageVision) || p.ConversionsDone != 3 || p.ConversionsFailed != 0 || firstCalls.Load() != 1 || saved.Status != "complete" || jsonText(saved) != jsonText(conversionStatus(t, s, first)) {
		t.Fatal(p, saved, firstCalls.Load())
	}
	if p = controlRequest(t, s, stageVision, "pause").Processing; p.isPaused(stageVision) || p.Converting == nil || p.Converting.Status != "complete" {
		t.Fatal(p)
	}
}

func TestConversionPauseRecoveryAndExplicitRetry(t *testing.T) {
	s, m := poolFixture(t, true, 1, 2)
	if _, err := s.Store.DB.Exec("UPDATE translations SET ocr_required=1 WHERE document_id='doc'"); err != nil {
		t.Fatal(err)
	}
	_, _, claim, ok := s.processing.claimConversion(t.Context())
	if !ok {
		t.Fatal("no claim")
	}
	defer claim.release()
	controlRequest(t, s, stageVision, "pause")
	if claim.ctx.Err() == nil {
		t.Fatal("background claim still active")
	}
	// Simulate a crash between saving pause and requeuing the running row.
	store, err := OpenStore(s.Store.Root)
	if err != nil {
		t.Fatal(err)
	}
	defer store.DB.Close()
	restarted := NewServer(store, "test-secret", "")
	defer restarted.Close()
	restarted.processing.recoverConversions()
	p, err := store.processing("doc")
	if err != nil || !p.isPaused(stageVision) || p.Converting == nil || p.Converting.Status != "paused" || conversionStatus(t, restarted, m.Blocks[0]).Status != "pending" {
		t.Fatal(p, err)
	}
	for _, q := range []struct {
		query string
		args  []any
	}{
		{conversionCandidates + conversionOrder, []any{0, 0}},
		{focusedCandidates, []any{0, "doc", 1, 0}},
		{blockingCandidates, []any{0}},
	} {
		var doc, block, hash string
		if err := store.DB.QueryRow(q.query, q.args...).Scan(&doc, &block, &hash); !errors.Is(err, sql.ErrNoRows) {
			t.Fatal("paused queue returned a candidate", doc, block, err)
		}
	}
	restarted.processing.vision = vision.FromInference(func(ctx context.Context, _ string, crop []byte, ready func()) (string, error) {
		ready()
		if string(crop) == m.Blocks[0].ID {
			// Toggling the background queue cannot interrupt an explicit retry.
			controlRequest(t, restarted, stageVision, "resume")
			controlRequest(t, restarted, stageVision, "pause")
		}
		return "recognized text", ctx.Err()
	})
	for i, want := range []string{"paused", "complete"} {
		block := m.Blocks[i]
		if code, message := restarted.processing.enqueueConversion("doc", block.ID); code != 202 {
			t.Fatal(code, message)
		}
		doc, b, c, ok := restarted.processing.claimConversion(t.Context())
		if !ok {
			t.Fatal("manual crop not claimed")
		}
		restarted.processing.convertImage(doc, b, c)
		if c.Priority != 1 || b.ID != block.ID {
			t.Fatal("wrong manual crop", c)
		}
		p, err = store.processing(doc)
		if err != nil || p.ConversionsDone != i+1 || p.isPaused(stageVision) != (want == "paused") || p.Converting == nil || p.Converting.Status != want {
			t.Fatal(p, p.Converting, err)
		}
	}
}

func TestConversionPauseCommitBoundary(t *testing.T) {
	s, _ := poolFixture(t, false, 1)
	doc, block, c, ok := s.processing.claimForTest(t)
	if !ok {
		t.Fatal("no background crop")
	}
	if _, err := s.Store.DB.Exec("CREATE TRIGGER reject_pause BEFORE UPDATE ON document_processing BEGIN SELECT RAISE(ABORT,'blocked'); END"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.processing.controlProcessing(doc, stageVision, "pause"); err == nil || c.ctx.Err() != nil {
		t.Fatal("failed write must leave the claim active", err, c.ctx.Err())
	}
	if _, err := s.Store.DB.Exec("DROP TRIGGER reject_pause"); err != nil {
		t.Fatal(err)
	}
	controlRequest(t, s, stageVision, "pause")
	if c.ctx.Err() == nil {
		t.Fatal("failed pause lost the cancellation registration")
	}
	// Model the interval after the pause commits but before cancel reaches the claim.
	c.ctx = context.WithoutCancel(c.ctx)
	row := c.TranslationBlock
	row.Status, row.FormulaMarkdown = "complete", "late"
	if err := s.processing.settleConversion(doc, c, row); !errors.Is(err, context.Canceled) {
		t.Fatal("late save escaped cancellation", err)
	}
	if got := conversionStatus(t, s, block); got.Status != "pending" || got.FormulaMarkdown != "" {
		t.Fatal(got)
	}
}

func TestConversionPauseBetweenSelectionAndClaim(t *testing.T) {
	s, m := poolFixture(t, false, 1)
	var doc string
	var key translationKey
	if err := s.Store.DB.QueryRow(conversionCandidates+conversionOrder, 0, 0).Scan(&doc, &key.block, &key.hash); err != nil {
		t.Fatal(err)
	}
	before, err := s.Store.processing(doc)
	if err != nil {
		t.Fatal(err)
	}
	controlRequest(t, s, stageVision, "pause")
	// A translation control that read an earlier snapshot must preserve the pause.
	before.Status = "complete"
	if err := s.Store.updateProcessing(before, controlProgress); err != nil {
		t.Fatal(err)
	}
	_, _, err = s.processing.claimCandidate(t.Context(), doc, key, func() {})
	if !errors.Is(err, errStaleConversion) || conversionStatus(t, s, m.Blocks[0]).Status != "pending" {
		t.Fatal("claimed stale selection", err)
	}
	prepareReparseDocument(t, s)
	w := request(t, s, "POST", "/api/documents/doc/reparse", nil)
	p, err := s.Store.processing(doc)
	if w.Code != 202 || err != nil || !p.Reparsing || p.isPaused(stageVision) || p.Converting != nil {
		t.Fatal(w.Code, w.Body.String(), p, err)
	}
}
