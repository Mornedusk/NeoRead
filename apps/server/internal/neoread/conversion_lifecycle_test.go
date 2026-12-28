package neoread

import (
	"context"
	"testing"
	"time"

	"neoread.local/server/internal/vision"
)

func TestConversionTrashJoinsAndRestores(t *testing.T) {
	s, m := poolFixture(t, false, 1)
	started := make(chan struct{})
	s.processing.vision = vision.FromInference(func(ctx context.Context, _ string, _ []byte, ready func()) (string, error) {
		ready()
		close(started)
		<-ctx.Done()
		return "x", nil
	})
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	doc, b, c, ok := s.processing.claimConversion(ctx)
	if !ok {
		t.Fatal("missing work")
	}
	go s.processing.convertImage(doc, b, c)
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("not started")
	}
	if _, code, msg := s.library.moveToTrash(ctx, doc); code != 0 {
		t.Fatal(code, msg)
	}
	if got := conversionStatus(t, s, m.Blocks[0]); got.Status != "pending" || got.FormulaMarkdown != "" {
		t.Fatal(got)
	}
	if _, _, _, ok = s.processing.claimForTest(t); ok {
		t.Fatal("claimed trashed document")
	}
	if _, err := s.library.restore(doc); err != nil {
		t.Fatal(err)
	}
	_, _, next, ok := s.processing.claimForTest(t)
	if !ok || next.token == c.token {
		t.Fatal("not reclaimed")
	}
}

func TestConversionSaveFailureReleasesClaim(t *testing.T) {
	for _, reject := range []string{"translations", "document_processing"} {
		t.Run(reject, func(t *testing.T) {
			s, m := poolFixture(t, true, 1)
			doc, b, c, ok := s.processing.claimConversion(t.Context())
			if !ok {
				t.Fatal("no work")
			}
			defer c.release()
			if _, err := s.Store.DB.Exec("UPDATE translations SET ocr_required=1 WHERE document_id='doc'"); err != nil {
				t.Fatal(err)
			}
			trigger := "CREATE TRIGGER reject_save BEFORE UPDATE ON " + reject
			if reject == "translations" {
				trigger += " WHEN NEW.status='complete'"
			}
			if _, err := s.Store.DB.Exec(trigger + " BEGIN SELECT RAISE(ABORT,'blocked'); END"); err != nil {
				t.Fatal(err)
			}
			row := c.TranslationBlock
			row.Status, row.OCRText = "complete", "ignored"
			start := time.Now()
			if err := s.processing.settleConversion(doc, c, row); err == nil || time.Since(start) < 150*time.Millisecond {
				t.Fatal("missing retry", err)
			}
			if got := conversionStatus(t, s, b); got.Status != "pending" || got.OCRText != "" {
				t.Fatal(got)
			}
			var required int
			if err := s.Store.DB.QueryRow("SELECT ocr_required FROM translations WHERE document_id='doc'").Scan(&required); err != nil || required != 1 {
				t.Fatal(err, required)
			}
			if _, err := s.Store.DB.Exec("DROP TRIGGER reject_save"); err != nil {
				t.Fatal(err)
			}
			_, _, next, ok := s.processing.claimForTest(t)
			if !ok || next.token == c.token {
				t.Fatal("no retry")
			}
			if err := s.processing.releaseConversion(doc, c); err != nil {
				t.Fatal(err)
			}
			if got := conversionStatus(t, s, m.Blocks[0]); got.Status != "running" {
				t.Fatal(got)
			}
		})
	}
}

func TestConversionTrashRetriesInterruptedRequeue(t *testing.T) {
	s, m := poolFixture(t, true, 1)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	if _, err := s.Store.DB.Exec("UPDATE translations SET ocr_required=1 WHERE document_id='doc'"); err != nil {
		t.Fatal(err)
	}
	doc, b, c, ok := s.processing.claimConversion(ctx)
	if !ok {
		t.Fatal("missing claim")
	}
	trashed := make(chan int, 1)
	go func() {
		_, code, _ := s.library.moveToTrash(ctx, doc)
		trashed <- code
	}()
	<-c.ctx.Done()
	// SQLite total_changes includes trigger writes even after rollback. Capture
	// the writer's baseline after trashing and fail exactly the first two
	// attempts (normal requeue and first independent CAS), without timers.
	if _, err := s.Store.DB.Exec(`CREATE TEMP TABLE attempts AS SELECT total_changes() AS baseline;
 CREATE TEMP TRIGGER interrupt_requeue BEFORE UPDATE ON translations
 WHEN NEW.status='pending' AND total_changes() < (SELECT baseline+2 FROM attempts)
 BEGIN
 UPDATE attempts SET baseline=baseline;
 SELECT RAISE(ABORT,'temporary write failure');
 END`); err != nil {
		c.release()
		t.Fatal(err)
	}
	s.processing.convertImage(doc, b, c)
	if code := <-trashed; code != 0 {
		t.Fatal(code)
	}
	if got := conversionStatus(t, s, m.Blocks[0]); got.Status != "pending" {
		t.Fatal(got)
	}
	if _, err := s.library.restore(doc); err != nil {
		t.Fatal(err)
	}
	_, _, next, ok := s.processing.claimForTest(t)
	if !ok || next.token == c.token {
		t.Fatal("restored crop not reclaimed")
	}
	var required int
	if err := s.Store.DB.QueryRow("SELECT ocr_required FROM translations WHERE document_id=?", doc).Scan(&required); err != nil || required != 1 {
		t.Fatal(required, err)
	}
}
