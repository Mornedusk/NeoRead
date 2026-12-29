package neoread

import (
	"encoding/json"

	"testing"
)

func storedAnnotationBody(t *testing.T, s *Server, id string) string {
	t.Helper()
	var body string
	if err := s.Store.DB.QueryRow("SELECT body FROM annotations WHERE id=?", id).Scan(&body); err != nil {
		t.Fatal(err)
	}
	return body
}
func scopedAnnotationFixture(t *testing.T, s *Server, m layoutManifest) Annotation {
	t.Helper()
	parts := []translationMarkRange{}
	for _, b := range m.Blocks {
		parts = append(parts, translationMarkRange{BlockID: b.ID, SourceHash: translationHash(b.Text), Start: new(0), End: new(3), Quote: "旧译文", SourceText: b.Text, TargetText: "旧译文"})
	}
	a := Annotation{ID: "multi", DocumentID: "doc", Kind: "note", Note: "keep note", Quote: "旧译文旧译文", CreatedAt: "2026-01-01"}
	a.Location = json.RawMessage(jsonText(map[string]any{"type": "pdf", "page": 1, "translation": translationMark{Ranges: parts}}))
	if _, err := s.Store.DB.Exec("INSERT INTO annotations VALUES(?,?,?)", a.ID, a.DocumentID, jsonText(a)); err != nil {
		t.Fatal(err)
	}
	return a
}
func TestRetranslationRecoversOnlyCompletedParagraphRanges(t *testing.T) {
	s, p, m := completedTranslationFixture(t)
	a := scopedAnnotationFixture(t, s, m)
	unrelated := `{"id":"unrelated","location":{"type":"pdf","page":99},"note":{"not-decoded":true}}`
	if _, err := s.Store.DB.Exec("INSERT INTO annotations VALUES('unrelated','doc',?)", unrelated); err != nil {
		t.Fatal(err)
	}
	current := newTranslation(m.Blocks[0])
	current.Status = "complete"
	current.Target = "新的译文"
	if err := s.translation.saveTranslation("doc", current, m); err != nil {
		t.Fatal(err)
	}
	var updated Annotation
	if err := json.Unmarshal([]byte(storedAnnotationBody(t, s, a.ID)), &updated); err != nil {
		t.Fatal(err)
	}
	before, after := recoveredMark(t, a), recoveredMark(t, updated)
	if after.Ranges[0].TargetText != before.Ranges[0].TargetText || !after.Ranges[0].Unresolved || after.Ranges[0].Quote != before.Ranges[0].Quote {
		t.Fatalf("lost original evidence: %+v", after)
	}
	if jsonText(before.Ranges[1]) != jsonText(after.Ranges[1]) {
		t.Fatal("untranslated range changed")
	}
	if updated.Note != a.Note || updated.CreatedAt != a.CreatedAt {
		t.Fatal("note metadata changed")
	}
	if storedAnnotationBody(t, s, "unrelated") != unrelated {
		t.Fatal("unrelated note changed")
	}
	if _, err := s.Store.DB.Exec("DELETE FROM annotations WHERE id='unrelated'"); err != nil {
		t.Fatal(err)
	}
	if err := s.translation.queueRetranslation(p, m, translationRunOptions{}); err != nil {
		t.Fatal(err)
	}
	saved := storedAnnotationBody(t, s, a.ID)
	current.Status = "failed"
	if err := s.translation.saveTranslation("doc", current, m); err != nil {
		t.Fatal(err)
	}
	if storedAnnotationBody(t, s, a.ID) != saved {
		t.Fatal("failed translation modified notes")
	}
}
func TestRetranslationMatchesReparsedBlockWithoutTouchingOtherRanges(t *testing.T) {
	s, p, m := completedTranslationFixture(t)
	a := scopedAnnotationFixture(t, s, m)
	if err := s.translation.queueRetranslation(p, m, translationRunOptions{}); err != nil {
		t.Fatal(err)
	}
	m.Blocks[0].ID = "p1-b99"
	current := newTranslation(m.Blocks[0])
	current.Status = "complete"
	current.Target = "前言旧译文"
	if err := s.translation.saveTranslation("doc", current, m); err != nil {
		t.Fatal(err)
	}
	var updated Annotation
	_ = json.Unmarshal([]byte(storedAnnotationBody(t, s, a.ID)), &updated)
	mark := recoveredMark(t, updated)
	if mark.Ranges[0].BlockID != "p1-b99" || mark.Ranges[1].BlockID != m.Blocks[1].ID {
		t.Fatalf("incorrect scope: %+v", mark)
	}
}
func TestScopedRecoveryAndTranslationCommitAtomically(t *testing.T) {
	s, _, m := completedTranslationFixture(t)
	a := scopedAnnotationFixture(t, s, m)
	before := storedAnnotationBody(t, s, a.ID)
	if _, err := s.Store.DB.Exec("CREATE TRIGGER reject_annotation BEFORE UPDATE ON annotations BEGIN SELECT RAISE(ABORT, 'test rollback'); END"); err != nil {
		t.Fatal(err)
	}
	current := newTranslation(m.Blocks[0])
	current.Status = "complete"
	current.Target = "新译文"
	if err := s.translation.saveTranslation("doc", current, m); err == nil {
		t.Fatal("expected rollback")
	}
	if storedAnnotationBody(t, s, a.ID) != before {
		t.Fatal("annotation changed after rollback")
	}
	assertVisibleOldTranslation(t, s)
}
