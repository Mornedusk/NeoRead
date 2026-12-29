package neoread

import (
	"context"
	"testing"
)

func TestPaperParsingRetryPreservesManualTranslation(t *testing.T) {
	for _, action := range []string{"start", "retry"} {
		t.Run(action, func(t *testing.T) {
			s, _ := processingFixture(t)
			p := importedProcessing("doc", false, `{"autoTranslateMaxPages":0}`)
			p.Status = "failed"
			if err := s.Store.saveProcessing(p); err != nil {
				t.Fatal(err)
			}
			if action == "retry" {
				p = controlRequest(t, s, stageLayout, action).Processing
			} else {
				p = assistanceRequest(t, s, action)
			}
			if !p.Enabled || p.Phase != "learning" || p.Status != "queued" || p.AutoTranslateMaxPages == nil || *p.AutoTranslateMaxPages != 0 {
				t.Fatalf("retry changed translation preference: %+v", p)
			}
			if err := s.processing.learnPDF(context.Background(), &p); err != nil {
				t.Fatal(err)
			}
			if p.PagesDone != 2 || !p.ManualTranslation || p.Enabled {
				t.Fatalf("retry must finish parsing without enabling translation: %+v", p)
			}
		})
	}
}

func TestPaperParsingRetryReturnsSavedProcessing(t *testing.T) {
	s, p := processingFixture(t)
	p.Status = "failed"
	if err := s.Store.saveProcessing(p); err != nil {
		t.Fatal(err)
	}
	// A retry may share the previous clock tick on Windows. Seed an older record
	// so this checks that the response contains the newly persisted timestamp.
	if _, err := s.Store.DB.Exec("UPDATE document_processing SET body=json_set(body,'$.updatedAt',?) WHERE document_id=?", "2000-01-01T00:00:00Z", "doc"); err != nil {
		t.Fatal(err)
	}
	failed, err := s.Store.processing("doc")
	if err != nil {
		t.Fatal(err)
	}

	returned := controlRequest(t, s, stageLayout, "retry").Processing
	saved, err := s.Store.processing("doc")
	if err != nil {
		t.Fatal(err)
	}
	if returned.Status != "queued" || saved.Status != "queued" || returned.UpdatedAt != saved.UpdatedAt || returned.UpdatedAt == failed.UpdatedAt {
		t.Fatalf("retry returned stale state: failed=%+v returned=%+v saved=%+v", failed, returned, saved)
	}
}

func TestStartupRespectsPausedParsing(t *testing.T) {
	for _, tc := range []struct {
		name, library, phase string
		retranslating        bool
	}{
		{"paper parsing", "papers", "learning", false},
		{"paper translation", "papers", "translating", false},
		{"book parsing", "books", "learning", false},
		{"retranslation", "papers", "learning", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s, p := processingFixture(t)
			if _, err := s.Store.DB.Exec("UPDATE documents SET by_chapter=? WHERE id='doc'", tc.library == "books"); err != nil {
				t.Fatal(err)
			}
			p.Enabled, p.Status, p.Phase, p.Retranslating = false, "paused", tc.phase, tc.retranslating
			if err := s.Store.saveProcessing(p); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithCancel(context.Background())
			cancel()
			s.StartProcessing(ctx)()
			got, err := s.Store.processing("doc")
			if err != nil || got.Enabled {
				t.Fatalf("wrong recovery: %+v %v", got, err)
			}
			if got.Status != "paused" {
				t.Fatalf("unrelated pause changed: %+v", got)
			}
		})
	}
}
