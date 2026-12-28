package neoread

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"testing"
)

func TestChapterEnqueueRollback(t *testing.T) {
	for _, tc := range []struct{ name, trigger string }{
		{"second_row", "BEFORE INSERT ON translations WHEN NEW.block_id='p1-b2'"},
		{"task_scope", "BEFORE UPDATE ON document_processing WHEN json_extract(NEW.body,'$.translationScopeKind')='chapter'"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, _, m := completedTranslationFixture(t)
			if _, err := s.Store.DB.Exec("UPDATE documents SET by_chapter=1"); err != nil {
				t.Fatal(err)
			}
			note := insertRecoveryMark(t, s, m.Blocks[0], "旧译文", "")
			original := storedAnnotationBody(t, s, note.ID)
			before, _ := s.Store.processing("doc")
			_, events, stop, err := s.translation.subscribeTranslations("doc")
			if err != nil {
				t.Fatal(err)
			}
			defer stop()
			if _, err = s.Store.DB.Exec("CREATE TRIGGER fail_enqueue " + tc.trigger + " BEGIN SELECT RAISE(FAIL,'disk failure'); END"); err != nil {
				t.Fatal(err)
			}
			w := request(t, s, "POST", "/api/documents/doc/translations/range", strings.NewReader(`{"fromPage":1,"toPage":1,"retranslate":true}`))
			if w.Code != 500 || len(events.ch) != 0 {
				t.Fatal(w.Code, len(events.ch))
			}
			reopened, err := OpenStore(s.Store.Root)
			if err != nil {
				t.Fatal(err)
			}
			defer reopened.DB.Close()
			after, err := reopened.processing("doc")
			if err != nil || jsonText(before) != jsonText(after) {
				t.Fatal("task changed", after, err)
			}
			rows, err := loadTranslationRows(reopened.DB, "doc", nil, true)
			if err != nil || len(rows.previous) != 0 || len(rows.current) != 2 || storedAnnotationBody(t, s, note.ID) != original {
				t.Fatal("half committed", rows, err)
			}
			for _, item := range rows.current {
				if item.Status != "complete" {
					t.Fatal(item)
				}
			}
		})
	}
}

func TestRejectedUnfinishedChapterPreservesOtherParagraph(t *testing.T) {
	s, m, _, _ := chapterPreemptionFixture(t)
	p, _ := s.Store.processing("doc")
	p.Phase, p.Status = "translating", "complete"
	p.Translating = &ProcessingStage{Status: "complete"}
	if err := s.Store.saveProcessing(p); err != nil {
		t.Fatal(err)
	}
	forceTranslationBlock(t, s, m.Blocks[len(m.Blocks)-1].ID)
	before, _ := s.Store.processing("doc")
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	task := &documentTask{cancel: cancel, done: make(chan struct{})}
	s.processing.queue.active = map[string]*documentTask{"doc": task}
	go func() { <-ctx.Done(); s.processing.queue.finish("doc", task) }()
	w := request(t, s, "POST", "/api/documents/doc/translations/range", strings.NewReader(`{"fromPage":1,"toPage":1,"retranslate":true}`))
	after, _ := s.Store.processing("doc")
	if w.Code != 409 || ctx.Err() != nil || jsonText(before) != jsonText(after) {
		t.Fatal(w.Code, ctx.Err(), after)
	}
	cancel()
	<-task.done
}

func TestChapterReplacesOwnParagraphUsingEffectiveStatus(t *testing.T) {
	s, _, m := completedTranslationFixture(t)
	if _, err := s.Store.DB.Exec("UPDATE documents SET by_chapter=1"); err != nil {
		t.Fatal(err)
	}
	forceTranslationBlock(t, s, m.Blocks[0].ID)
	result, err := s.translation.submitTranslation(translationRequest{document: "doc", chapter: &PageRange{1, 1}, replace: true})
	if err != nil || result.Queued != 2 {
		t.Fatal(result, err)
	}
	assertVisibleOldTranslation(t, s)
	p, _ := s.Store.processing("doc")
	if p.TranslationScopeKind != "chapter" || len(p.TranslationBlocks) != 2 {
		t.Fatal(p)
	}
}

func TestTranslationAdmissionRejectsTrashedDocuments(t *testing.T) {
	s, _, _ := completedTranslationFixture(t)
	if _, err := s.Store.DB.Exec("UPDATE documents SET deleted_at='yesterday'"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Store.ActiveDocument("doc"); !errors.Is(err, sql.ErrNoRows) {
		t.Fatal(err)
	}
	if d, err := s.Store.Document("doc"); err != nil || d.DeletedAt == "" {
		t.Fatal(d, err)
	}
	for endpoint, body := range map[string]string{
		"translations":       `{"blockId":"p1-b1","force":true}`,
		"translations/range": `{"fromPage":1,"toPage":1}`,
		"assistance":         `{"action":"retranslate"}`,
		"conversions":        `{"blockId":"p1-b1"}`,
		"reparse":            `{}`,
	} {
		if w := request(t, s, "POST", "/api/documents/doc/"+endpoint, strings.NewReader(body)); w.Code != 404 {
			t.Fatal(endpoint, w.Code, w.Body.String())
		}
	}
}
