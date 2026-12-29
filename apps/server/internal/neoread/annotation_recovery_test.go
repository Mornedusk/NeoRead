package neoread

import (
	"context"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func recoveryRequest(t *testing.T, s *Server) []Annotation {
	t.Helper()
	out := request(t, s, "POST", "/api/documents/doc/annotations/recover", strings.NewReader(`{}`))
	if out.Code != 200 {
		t.Fatalf("recover: %d %s", out.Code, out.Body.String())
	}
	out = request(t, s, "GET", "/api/documents/doc/annotations", nil)
	var items []Annotation
	if out.Code != 200 || json.Unmarshal(out.Body.Bytes(), &items) != nil {
		t.Fatal(out.Body.String())
	}
	return items
}

func TestRecoverHistoricalTranslationAndSplitLegacy(t *testing.T) {
	s, _, m := completedTranslationFixture(t)
	b := m.Blocks[0]
	a := Annotation{ID: "old", DocumentID: "doc", Kind: "highlight", Quote: "重要", Note: "保留笔记", Color: "#e6b94c", CreatedAt: "2026-01-01"}
	a.Location = json.RawMessage(`{"type":"pdf","page":1,"quote":"First sentence.","rects":[{"x":0.1,"y":0.1,"width":0.2,"height":0.1}],"translation":{"blockId":"` + b.ID + `","sourceHash":"` + translationHash(b.Text) + `","sentenceIndexes":[0],"start":2,"end":4},"sentenceLink":{"origin":"translation","parts":[{"blockId":"` + b.ID + `","sourceHash":"` + translationHash(b.Text) + `","sentenceIndex":0,"source":"First sentence.","target":"这是重要的结论。"}]}}`)
	if _, err := s.Store.DB.Exec("INSERT INTO annotations VALUES(?,?,?)", a.ID, a.DocumentID, jsonText(a)); err != nil {
		t.Fatal(err)
	}
	tx := newTranslation(b)
	tx.Status = "complete"
	tx.Sentences = []TranslationSentence{{Source: "First sentence.", Target: "这是一项重要的结论。"}, {Source: "Second sentence.", Target: "另一句。"}}
	if err := s.translation.saveTranslation("doc", tx); err != nil {
		t.Fatal(err)
	}
	items := recoveryRequest(t, s)
	if len(items) != 2 {
		t.Fatalf("want two independent sides, got %+v", items)
	}
	var source, translated int
	for _, item := range items {
		var loc map[string]json.RawMessage
		_ = json.Unmarshal(item.Location, &loc)
		if len(loc["sentenceLink"]) != 0 {
			t.Fatal("legacy link retained")
		}
		if len(loc["translation"]) == 0 {
			source++
			if item.Quote != "First sentence." {
				t.Fatal(item.Quote)
			}
		} else {
			translated++
			if !strings.Contains(string(item.Location), `"matchedQuote":"重要"`) {
				t.Fatal(string(item.Location))
			}
		}
		if item.Note != a.Note || item.CreatedAt != a.CreatedAt {
			t.Fatal("metadata lost")
		}
	}
	if source != 1 || translated != 1 {
		t.Fatal(source, translated)
	}
	if again := recoveryRequest(t, s); len(again) != 2 {
		t.Fatal("migration not idempotent")
	}
}

func insertRecoveryMark(t *testing.T, s *Server, b PDFBlock, quote, source string) Annotation {
	t.Helper()
	a := Annotation{ID: id(), DocumentID: "doc", Kind: "highlight", Quote: quote, Note: "note", Color: "#e6b94c", CreatedAt: now()}
	a.Location = json.RawMessage(jsonText(map[string]any{"type": "pdf", "page": 1, "translation": translationMark{translationMarkRange: translationMarkRange{BlockID: b.ID, SourceHash: translationHash(b.Text), SentenceIndexes: []int{0}, Start: 0, End: 2, SourceText: source}}}))
	if _, err := s.Store.DB.Exec("INSERT INTO annotations VALUES(?,?,?)", a.ID, a.DocumentID, jsonText(a)); err != nil {
		t.Fatal(err)
	}
	return a
}
func recoveredMark(t *testing.T, a Annotation) translationMark {
	t.Helper()
	var loc struct {
		Mark translationMark `json:"translation"`
	}
	if err := json.Unmarshal(a.Location, &loc); err != nil {
		t.Fatal(err)
	}
	return loc.Mark
}

func TestRecoveryPreservesTOCLineUntilTitleIsTranslated(t *testing.T) {
	s, _, m := completedTranslationFixture(t)
	b := m.Blocks[0]
	b.Label, b.Text = "content", "Intro ...... 1"
	m.Blocks, m.ParsedPages = []PDFBlock{b}, []int{1}
	if err := os.WriteFile(filepath.Join(s.analysisDir("doc"), "manifest.json"), []byte(jsonText(m)), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Store.DB.Exec("UPDATE documents SET by_chapter=1 WHERE id='doc'"); err != nil {
		t.Fatal(err)
	}
	old := TranslationBlock{BlockID: b.ID, SourceHash: translationHash(b.Text), Status: "complete",
		Sentences: []TranslationSentence{{Source: b.Text, Target: "简介 ...... 1"}}}
	if err := s.translation.saveTranslation("doc", old); err != nil {
		t.Fatal(err)
	}
	a := insertRecoveryMark(t, s, b, "简介", b.Text)
	out := request(t, s, "POST", "/api/documents/doc/annotations/recover", strings.NewReader(`{"force":true}`))
	if out.Code != 200 || !strings.Contains(out.Body.String(), `"checked":false`) {
		t.Fatal(out.Code, out.Body.String())
	}
	var body string
	if err := s.Store.DB.QueryRow("SELECT body FROM annotations WHERE id=?", a.ID).Scan(&body); err != nil || body != jsonText(a) {
		t.Fatal("idle title lost the original annotation or note", body, err)
	}
	current := newTranslation(b)
	current.Status = "complete"
	current.Sentences = []TranslationSentence{{Source: "In", Target: "简"}, {Source: "tro", Target: "介"}}
	if err := s.translation.saveTranslation("doc", current); err != nil {
		t.Fatal(err)
	}
	items := recoveryRequest(t, s)
	if len(items) != 1 || items[0].ID != a.ID || items[0].Note != a.Note || items[0].Quote != a.Quote || items[0].CreatedAt != a.CreatedAt {
		t.Fatal(items)
	}
	mark := recoveredMark(t, items[0])
	if !mark.Recovered || mark.SourceHash != translationHash("Intro") || mark.SourceText != "Intro" || !slices.Equal(mark.SentenceIndexes, []int{0, 1}) {
		t.Fatal(mark)
	}
}

func TestRecoveryRequiresUniqueSamePageTOCLine(t *testing.T) {
	s, _, _ := completedTranslationFixture(t)
	old := PDFBlock{ID: "p1-b1", Label: "content", Page: 1, Text: "Intro ...... 1"}
	a := insertRecoveryMark(t, s, old, "简介", old.Text)
	m := layoutManifest{ParsedPages: []int{1, 2}}
	var translations []TranslationBlock
	add := func(id string, page int) {
		b := old
		b.ID, b.Page = id, page
		m.Blocks = append(m.Blocks, b)
		row := newTranslation(b)
		row.Status, row.Sentences = "complete", []TranslationSentence{{Source: "Intro", Target: "简介"}}
		translations = append(translations, row)
	}
	add("p2-b1", 2)
	if got, outcome := recoverTranslationAnnotation(a, m, translations, false); !recoveredMark(t, got).Unresolved || outcome != recoveryUnresolved {
		t.Fatal("matched a different page after the original disappeared")
	}
	add("p1-b2", 1)
	got, outcome := recoverTranslationAnnotation(a, m, translations, false)
	if outcome != recoveryResolved || recoveredMark(t, got).BlockID != "p1-b2" {
		t.Fatal("failed to recover a renumbered line", got)
	}
	add("p1-b3", 1)
	filtered := indexLayout(m).selectIDs([]string{"p1-b2"})
	if partial, _ := recoverTranslationAnnotation(a, filtered, translations, true); jsonText(partial) != jsonText(a) {
		t.Fatal("reassigned using a filtered page", partial)
	}
	if got, outcome = recoverTranslationAnnotation(a, m, translations, false); outcome != recoveryUnresolved || !recoveredMark(t, got).Unresolved || recoveredMark(t, got).BlockID != old.ID {
		t.Fatal("ambiguous line was deleted or reassigned", got)
	}
}

func TestRecoveryDoesNotExpandMissingQuote(t *testing.T) {
	s, _, m := completedTranslationFixture(t)
	b := m.Blocks[0]
	insertRecoveryMark(t, s, b, "找不到的词", b.Text)
	tx := newTranslation(b)
	tx.Status = "complete"
	tx.Sentences = []TranslationSentence{{Source: "First sentence.", Target: "新的一句。"}, {Source: "Second sentence.", Target: "另外一句。"}}
	if err := s.translation.saveTranslation("doc", tx); err != nil {
		t.Fatal(err)
	}
	items := recoveryRequest(t, s)
	if len(items) != 1 {
		t.Fatal(items)
	}
	mark := recoveredMark(t, items[0])
	if !mark.Unresolved || mark.WholeSentence || mark.Quote != "找不到的词" || mark.TargetText != "" || !slices.Equal(mark.SentenceIndexes, []int{0}) {
		t.Fatalf("%+v", mark)
	}
}
func TestRecoveryPreservesOrphanedTranslationAndSkipsChecked(t *testing.T) {
	s, _, m := completedTranslationFixture(t)
	a := insertRecoveryMark(t, s, m.Blocks[0], "旧译文", "")
	recoveryRequest(t, s)
	var checked bool
	if err := s.Store.DB.QueryRow("SELECT checked FROM annotation_recovery WHERE document_id='doc'").Scan(&checked); err != nil || !checked {
		t.Fatal(err, checked)
	}
	orphan := a
	orphan.ID = "orphan"
	orphan.Location = json.RawMessage(`{"type":"pdf","page":99,"translation":{"blockId":"gone","sourceHash":"gone","sentenceIndexes":[0],"start":0,"end":2}}`)
	source := a
	source.ID = "source"
	source.Location = json.RawMessage(`{"type":"pdf","page":99,"quote":"source"}`)
	for _, item := range []Annotation{orphan, source} {
		if _, err := s.Store.DB.Exec("INSERT INTO annotations VALUES(?,?,?)", item.ID, item.DocumentID, jsonText(item)); err != nil {
			t.Fatal(err)
		}
	}
	if items := recoveryRequest(t, s); len(items) != 3 {
		t.Fatal("checked document was scanned again", items)
	}
	out := request(t, s, "POST", "/api/documents/doc/annotations/recover", strings.NewReader(`{"force":true}`))
	if out.Code != 200 {
		t.Fatal(out.Body.String())
	}
	items := recoveryRequest(t, s)
	if len(items) != 3 || storedAnnotationBody(t, s, source.ID) != jsonText(source) {
		t.Fatal(items)
	}
	var saved Annotation
	if err := json.Unmarshal([]byte(storedAnnotationBody(t, s, orphan.ID)), &saved); err != nil {
		t.Fatal(err)
	}
	mark := recoveredMark(t, saved)
	if !mark.Unresolved || len(mark.Ranges) != 1 || !mark.Ranges[0].Unresolved || mark.BlockID != "gone" || mark.SourceHash != "gone" || mark.Start != 0 || mark.End != 2 || saved.Quote != orphan.Quote || saved.Note != orphan.Note || mark.Quote != orphan.Quote {
		t.Fatal(saved, mark)
	}
}
func TestRecoveryRefusesRetranslatingOrIncompleteData(t *testing.T) {
	s, _, m := completedTranslationFixture(t)
	insertRecoveryMark(t, s, m.Blocks[0], "旧译文", "")
	assistanceRequest(t, s, "retranslate")
	out := request(t, s, "POST", "/api/documents/doc/annotations/recover", strings.NewReader(`{}`))
	if out.Code != 200 || !strings.Contains(out.Body.String(), `"checked":false`) {
		t.Fatal(out.Code, out.Body.String())
	}
	var count int
	_ = s.Store.DB.QueryRow("SELECT count(*) FROM annotations").Scan(&count)
	if count != 1 {
		t.Fatal("annotation deleted while retranslating")
	}
}
func TestRecoveryAndRetranslationAreMutuallyExclusive(t *testing.T) {
	s, _, _ := completedTranslationFixture(t)
	lock := s.annotation.annotationRecoveryLock("doc")
	lock.Lock()
	defer lock.Unlock()
	for _, route := range []struct{ url, body string }{{"annotations/recover", `{}`}, {"assistance", `{"action":"retranslate"}`}} {
		out := request(t, s, "POST", "/api/documents/doc/"+route.url, strings.NewReader(route.body))
		if out.Code != 409 {
			t.Fatal(out.Code, out.Body.String())
		}
	}
}
func TestRecoveryCancelledTransactionDoesNotPartiallyMigrate(t *testing.T) {
	s, _, m := completedTranslationFixture(t)
	insertRecoveryMark(t, s, m.Blocks[0], "旧译文", "")
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	tx, err := s.Store.DB.Begin()
	if err != nil {
		t.Fatal(err)
	}
	translations := m.translationItems()
	_, _, err = s.annotation.recoverAnnotationRows(ctx, tx, "doc", m, translations)
	_ = tx.Rollback()
	if !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	var count int
	_ = s.Store.DB.QueryRow("SELECT count(*) FROM annotations").Scan(&count)
	if count != 1 {
		t.Fatal(count)
	}
	var checked bool
	_ = s.Store.DB.QueryRow("SELECT checked FROM annotation_recovery WHERE document_id='doc'").Scan(&checked)
	if checked {
		t.Fatal("cancelled check marked complete")
	}
}
func TestRecoveryCapturesOldContextBeforeRetranslation(t *testing.T) {
	s, _, m := completedTranslationFixture(t)
	insertRecoveryMark(t, s, m.Blocks[0], "旧译文", "")
	assistanceRequest(t, s, "retranslate")
	out := request(t, s, "GET", "/api/documents/doc/annotations", nil)
	var items []Annotation
	_ = json.Unmarshal(out.Body.Bytes(), &items)
	mark := recoveredMark(t, items[0])
	if mark.SourceText != m.Blocks[0].Text || mark.TargetText != "旧译文" {
		t.Fatalf("%+v", mark)
	}
}
func TestRecoveryRequiresUniqueExactOrNormalizedQuote(t *testing.T) {
	for _, test := range []struct{ quote, target, want string }{
		{"重要", "这是一项重要的重要结论", ""},
		{"abcd", "xxabceyy", ""},
		{"abcde", "abXYe", ""},
		{"abcde", "aXYZf", ""},
		{"安全性", "安定性", ""},
		{"12345", "12346", ""},
		{"Ａ B", "A　B", "A　B"},
	} {
		match, _ := projectTarget(test.target).matchQuote(test.quote, "", 0, 0)
		if got := match.text; got != test.want {
			t.Errorf("%q in %q = %q want %q", test.quote, test.target, got, test.want)
		}
	}
}

func TestRecoveryReparsedBlockUsesSourceEvidenceAndKeepsSingleSides(t *testing.T) {
	s, _, m := completedTranslationFixture(t)
	old := m.Blocks[0]
	insertRecoveryMark(t, s, old, "表达", "First sentence.")
	source := Annotation{ID: "source-only", DocumentID: "doc", Kind: "highlight", Quote: "First sentence.", Location: json.RawMessage(`{"type":"pdf","page":1,"quote":"First sentence."}`)}
	_, err := s.Store.DB.Exec("INSERT INTO annotations VALUES(?,?,?)", source.ID, source.DocumentID, jsonText(source))
	if err != nil {
		t.Fatal(err)
	}
	m.Blocks[0].ID = "p1-b9"
	if err = os.WriteFile(filepath.Join(s.analysisDir("doc"), "manifest.json"), []byte(jsonText(m)), 0600); err != nil {
		t.Fatal(err)
	}
	current := newTranslation(m.Blocks[0])
	current.Status = "complete"
	current.Sentences = []TranslationSentence{{Source: "First sentence.", Target: "新的表达。"}, {Source: "Second sentence.", Target: "第二句。"}}
	if err = s.translation.saveTranslation("doc", current); err != nil {
		t.Fatal(err)
	}
	items := recoveryRequest(t, s)
	if len(items) != 2 {
		t.Fatal(items)
	}
	for _, item := range items {
		if item.ID != source.ID {
			mark := recoveredMark(t, item)
			if mark.BlockID != "p1-b9" || mark.WholeSentence || mark.MatchedQuote != "表达" || !slices.Equal(mark.SentenceIndexes, []int{0}) {
				t.Fatalf("%+v", mark)
			}
		}
	}
	reopened, err := OpenStore(s.Store.Root)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.DB.Close()
	again := recoveryRequest(t, NewServer(reopened, "test-secret", ""))
	if len(again) != 2 {
		t.Fatal(again)
	}
	var checked bool
	if err = reopened.DB.QueryRow("SELECT checked FROM annotation_recovery WHERE document_id='doc'").Scan(&checked); err != nil || !checked {
		t.Fatal(err, checked)
	}
}
func TestRecoveryLegacySourceOriginKeepsOriginalIdentity(t *testing.T) {
	s, _, m := completedTranslationFixture(t)
	b := m.Blocks[0]
	a := Annotation{ID: "source-origin", DocumentID: "doc", Kind: "note", Quote: "First sentence.", Note: "my note", Color: "#e6b94c", CreatedAt: now()}
	a.Location = json.RawMessage(jsonText(map[string]any{"type": "pdf", "page": 1, "sentenceLink": legacySentenceLink{Origin: "source", Parts: []legacySentencePart{{BlockID: b.ID, SourceHash: translationHash(b.Text), SentenceIndex: 0, Source: "First sentence.", Target: "第一句。"}}}}))
	_, err := s.Store.DB.Exec("INSERT INTO annotations VALUES(?,?,?)", a.ID, a.DocumentID, jsonText(a))
	if err != nil {
		t.Fatal(err)
	}
	items := recoveryRequest(t, s)
	if len(items) != 2 {
		t.Fatal(items)
	}
	for _, item := range items {
		if item.ID == a.ID {
			if strings.Contains(string(item.Location), "translation") || item.Quote != a.Quote {
				t.Fatal(item)
			}
		} else {
			if !recoveredMark(t, item).WholeSentence || item.Quote != "第一句。" || item.Note != a.Note {
				t.Fatal(item)
			}
		}
	}
}
func TestRecoveryDefersMissingUnparsedPages(t *testing.T) {
	s, _, m := completedTranslationFixture(t)
	a := insertRecoveryMark(t, s, m.Blocks[0], "quote", "")
	a.Location = json.RawMessage(`{"type":"pdf","page":99,"translation":{"blockId":"missing","sourceHash":"missing","sentenceIndexes":[0],"start":0,"end":2}}`)
	_, err := s.Store.DB.Exec("UPDATE annotations SET body=? WHERE id=?", jsonText(a), a.ID)
	if err != nil {
		t.Fatal(err)
	}
	m.ParsedPages = []int{1}
	if err = os.WriteFile(filepath.Join(s.analysisDir("doc"), "manifest.json"), []byte(jsonText(m)), 0600); err != nil {
		t.Fatal(err)
	}
	out := request(t, s, "POST", "/api/documents/doc/annotations/recover", strings.NewReader(`{}`))
	if out.Code != 200 || !strings.Contains(out.Body.String(), `"checked":false`) {
		t.Fatal(out.Code, out.Body.String())
	}
	var count int
	_ = s.Store.DB.QueryRow("SELECT count(*) FROM annotations").Scan(&count)
	if count != 1 {
		t.Fatal("unparsed page treated as orphan")
	}
	var pending Annotation
	if err := json.Unmarshal([]byte(storedAnnotationBody(t, s, a.ID)), &pending); err != nil || !recoveredMark(t, pending).Unresolved || pending.Quote != a.Quote || pending.Note != a.Note {
		t.Fatal(pending, err)
	}
}

func TestRecoveryReanchorsWhenOnlyEarlierSentenceLengthChanges(t *testing.T) {
	s, _, m := completedTranslationFixture(t)
	b := m.Blocks[0]
	a := insertRecoveryMark(t, s, b, "重要", "Second sentence.")
	var loc map[string]json.RawMessage
	_ = json.Unmarshal(a.Location, &loc)
	mark := recoveredMark(t, a)
	mark.Start, mark.End = 2, 4
	mark.SentenceIndexes = []int{1}
	mark.TargetText = "重要"
	loc["translation"] = json.RawMessage(jsonText(mark))
	a.Location = json.RawMessage(jsonText(loc))
	_, err := s.Store.DB.Exec("UPDATE annotations SET body=? WHERE id=?", jsonText(a), a.ID)
	if err != nil {
		t.Fatal(err)
	}
	current := newTranslation(b)
	current.Status = "complete"
	current.Sentences = []TranslationSentence{{Source: "First sentence.", Target: "第一句现在变得更长。"}, {Source: "Second sentence.", Target: "重要"}}
	if err = s.translation.saveTranslation("doc", current); err != nil {
		t.Fatal(err)
	}
	items := recoveryRequest(t, s)
	mark = recoveredMark(t, items[0])
	if !mark.Recovered || mark.MatchedQuote != "重要" || !slices.Equal(mark.SentenceIndexes, []int{1}) {
		t.Fatalf("old paragraph offsets survived: %+v", mark)
	}
}
func TestRecoveryUndoRestoringStaleMarkResetsCheck(t *testing.T) {
	s, _, m := completedTranslationFixture(t)
	a := insertRecoveryMark(t, s, m.Blocks[0], "旧译文", "")
	out := undoRequest(t, s, "client", "DELETE", "/api/documents/doc/annotations/"+a.ID, nil)
	if out.Code != 204 {
		t.Fatal(out.Code, out.Body.String())
	}
	recoveryRequest(t, s)
	undoLast(t, s, "client")
	var checked bool
	if err := s.Store.DB.QueryRow("SELECT checked FROM annotation_recovery WHERE document_id='doc'").Scan(&checked); err != nil || checked {
		t.Fatal("undo did not reset check", err, checked)
	}
	items := recoveryRequest(t, s)
	if len(items) != 1 || !recoveredMark(t, items[0]).Recovered {
		t.Fatal(items)
	}
}

func TestRecoveryCheckedFastPathAndBusyLocksDoNotWait(t *testing.T) {
	s, _, _ := completedTranslationFixture(t)
	recoveryRequest(t, s)
	releaseWrites := s.annotation.annotationWrites.lock("doc")
	unlock := s.Store.processingLocks.lock("doc")
	// Release after a deadline even if the handler regresses to blocking locks.
	done := make(chan struct{})
	out := httptest.NewRecorder()
	r := httptest.NewRequest("POST", "http://127.0.0.1:17840/api/documents/doc/annotations/recover", strings.NewReader(`{}`))
	r.Header.Set("Authorization", "Bearer "+s.Token)
	go func() { s.Handler().ServeHTTP(out, r); close(done) }()
	waited := false
	select {
	case <-done:
	case <-time.After(time.Second):
		waited = true
	}
	unlock()
	releaseWrites()
	<-done
	if waited || out.Code != 200 {
		t.Fatal("checked fast path waited for mutation locks", out.Code)
	}
	_, err := s.Store.DB.Exec("UPDATE annotation_recovery SET checked=0 WHERE document_id='doc'")
	if err != nil {
		t.Fatal(err)
	}
	for _, acquire := range []func() func(){
		func() func() { return s.annotation.annotationWrites.lock("doc") },
		func() func() { return s.Store.processingLocks.lock("doc") },
	} {
		release := acquire()
		out = httptest.NewRecorder()
		done = make(chan struct{})
		r = httptest.NewRequest("POST", "http://127.0.0.1:17840/api/documents/doc/annotations/recover", strings.NewReader(`{}`))
		r.Header.Set("Authorization", "Bearer "+s.Token)
		go func() { s.Handler().ServeHTTP(out, r); close(done) }()
		waited = false
		select {
		case <-done:
		case <-time.After(time.Second):
			waited = true
		}
		release()
		<-done
		if waited || out.Code != 409 {
			t.Fatal("busy lock queued check", out.Code)
		}
	}
}

func TestRecoveryRollbackRestoresRowsCheckAndRevision(t *testing.T) {
	s, _, m := completedTranslationFixture(t)
	a := scopedAnnotationFixture(t, s, m)
	body := storedAnnotationBody(t, s, a.ID)
	if _, err := s.Store.DB.Exec(`INSERT INTO annotations(id,document_id,body) VALUES('z','doc',json_set(?,'$.id','z'));
 INSERT INTO annotation_recovery(document_id,checked) VALUES('doc',1) ON CONFLICT DO UPDATE SET checked=1;
 CREATE TRIGGER reject_last BEFORE UPDATE ON annotations WHEN OLD.id='z'
 BEGIN SELECT RAISE(ABORT,'reject second update'); END`, body); err != nil {
		t.Fatal(err)
	}
	// Make both ranges unlocatable, forcing UPDATE even on the first row.
	if _, err := s.Store.DB.Exec(`UPDATE translations SET body=json_set(body,'$.sentences[0].target','已重写')`); err != nil {
		t.Fatal(err)
	}
	revision := s.annotation.annotationRevision("doc")
	second := storedAnnotationBody(t, s, "z")
	force := func() int {
		return request(t, s, "POST", "/api/documents/doc/annotations/recover", strings.NewReader(`{"force":true}`)).Code
	}
	if code := force(); code != 500 {
		t.Fatal(code)
	}
	if storedAnnotationBody(t, s, a.ID) != body || storedAnnotationBody(t, s, "z") != second || s.annotation.annotationRevision("doc") != revision {
		t.Fatal("partially committed failed recovery")
	}
	var checked bool
	if err := s.Store.DB.QueryRow("SELECT checked FROM annotation_recovery WHERE document_id='doc'").Scan(&checked); err != nil || !checked {
		t.Fatal(checked, err)
	}
	if _, err := s.Store.DB.Exec("DROP TRIGGER reject_last"); err != nil {
		t.Fatal(err)
	}
	if code := force(); code != 200 || s.annotation.annotationRevision("doc") == revision || storedAnnotationBody(t, s, a.ID) == body {
		t.Fatal("retry did not publish committed changes", code)
	}
	revision = s.annotation.annotationRevision("doc")
	if code := force(); code != 200 || s.annotation.annotationRevision("doc") != revision {
		t.Fatal("unchanged check rewrote the annotations", code)
	}
}

func TestRecoveryPreservesPartialRangeAndQuestionEvidence(t *testing.T) {
	s, _, m := completedTranslationFixture(t)
	hash := newTranslation(m.Blocks[0]).SourceHash
	body := `{"id":"partial","documentId":"doc","kind":"question","quote":"旧译文 原摘录","note":"为什么","color":"#aabbcc","tags":["保留"],"answerId":"answer","resolved":true,"extra":"metadata",
 "location":{"type":"pdf","page":1,"translation":{"blockId":"p1-b1","sourceHash":"` + hash + `","sentenceIndexes":[0],"start":0,"end":3,"ranges":[
 {"blockId":"p1-b1","sourceHash":"` + hash + `","sentenceIndexes":[0],"start":0,"end":3,"quote":"旧译文"},
 {"blockId":"p1-b77","sourceHash":"missing","sentenceIndexes":[3],"start":2,"end":5,"quote":"原摘录","sourceText":"lost","renderedText":"😀原摘录","targetText":"😀**原摘录**","location":{"extra":9},"extra":"proof"}]}}}`
	if _, err := s.Store.DB.Exec("INSERT INTO annotations VALUES('partial','doc',?)", body); err != nil {
		t.Fatal(err)
	}
	if err := s.Store.saveMessage(Message{ID: "answer", DocumentID: "doc", Role: "assistant", Content: "回答"}); err != nil {
		t.Fatal(err)
	}
	items := recoveryRequest(t, s)
	if len(items) != 1 {
		t.Fatal(items)
	}
	got := items[0]
	parts := recoveredMark(t, got).Ranges
	if len(parts) != 2 || parts[0].Unresolved || !parts[1].Unresolved || parts[1].Quote != "原摘录" || parts[1].Start != 2 || parts[1].End != 5 || parts[1].SourceHash != "missing" || parts[1].BlockID != "p1-b77" || parts[1].RenderedText != "😀原摘录" || parts[1].TargetText != "😀**原摘录**" || parts[1].SourceText != "lost" {
		t.Fatal(parts)
	}
	stored := storedAnnotationBody(t, s, got.ID)
	for _, want := range []string{`"extra":"proof"`, `"extra":"metadata"`, `"location":{"extra":9}`} {
		if !strings.Contains(stored, want) {
			t.Fatal(stored)
		}
	}
	if got.Quote != "旧译文 原摘录" || got.Note != "为什么" || got.AnswerID != "answer" || !got.Resolved || got.Color != "#aabbcc" || !slices.Equal(got.Tags, []string{"保留"}) {
		t.Fatal(got)
	}
	exported := request(t, s, "GET", "/api/documents/doc/translations/export?annotations=1", nil).Body.String()
	for _, want := range []string{"[旧译文](#neoread-mark", "未定位的译文批注", "问题（续）** 「原摘录」", "回答"} {
		if !strings.Contains(exported, want) {
			t.Fatal(exported)
		}
	}
}

func TestRecoveryUnresolvedNeverDrawsOrMerges(t *testing.T) {
	part := translationMarkRange{BlockID: "p1-b1", SourceHash: "same", SentenceIndexes: []int{0}, Start: 0, End: 2, TargetText: "原词", Quote: "原词", Unresolved: true}
	targets := []string{"原词"}
	if _, ok := markSpans(newMarkTextModel(targets), targets, part); ok {
		t.Fatal("painted unresolved evidence")
	}
	loc := json.RawMessage(jsonText(map[string]any{"type": "pdf", "translation": translationMark{translationMarkRange: part, Ranges: []translationMarkRange{part}}}))
	a := Annotation{Kind: "highlight", Location: loc}
	if _, ok := mergeAnnotationMark(a, a); ok {
		t.Fatal("merged unresolved ranges")
	}
}
