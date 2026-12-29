package neoread

import (
	"bytes"
	"encoding/json"
	"math"
	"reflect"

	"sync"
	"testing"
)

func TestUnderlineMergeAPI(t *testing.T) {
	s := testServer(t)
	uploaded := upload(t, s, "reading-notes.pdf", sample(t, "reading-notes.pdf"))
	var doc Document
	if err := json.Unmarshal(uploaded.Body.Bytes(), &doc); err != nil {
		t.Fatal(err)
	}
	path := "/api/documents/" + doc.ID + "/annotations"
	save := func(x, width float64, quote string) Annotation {
		body, _ := json.Marshal(map[string]any{"kind": "underline", "quote": quote, "color": "#e6b94c", "location": map[string]any{"type": "pdf", "page": 1, "rects": []map[string]float64{{"x": x, "y": 0.2, "width": width, "height": 0.02}}}})
		w := request(t, s, "POST", path, bytes.NewReader(body))
		if w.Code != 201 {
			t.Fatalf("save: %d %s", w.Code, w.Body.String())
		}
		var a Annotation
		if err := json.Unmarshal(w.Body.Bytes(), &a); err != nil {
			t.Fatal(err)
		}
		return a
	}
	first := save(0.1, 0.3, "reading, describe")
	duplicate := save(0.1, 0.3, "reading, describe")
	if first.ID != duplicate.ID {
		t.Fatalf("duplicate underline created a new record: %s != %s", first.ID, duplicate.ID)
	}
	save(0.12, 0.04, "rea")
	merged := save(0.3, 0.3, "describe the question")
	var items []Annotation
	w := request(t, s, "GET", path, nil)
	if err := json.Unmarshal(w.Body.Bytes(), &items); err != nil {
		t.Fatal(err)
	}
	if len(items) != 1 {
		t.Fatalf("overlapping underlines remain: %d", len(items))
	}
	if merged.ID != first.ID || items[0].Quote != "reading, describe the question" {
		t.Fatalf("wrong merged record: %+v", items[0])
	}
	var location annotationPDFLocation
	json.Unmarshal(items[0].Location, &location)
	if len(location.Rects) != 1 || math.Abs(location.Rects[0].X-0.1) > 1e-8 || math.Abs(location.Rects[0].Width-0.5) > 1e-8 {
		t.Fatalf("wrong union: %+v", location.Rects)
	}
}

func TestHighlightMergeAPI(t *testing.T) {
	s := testServer(t)
	uploaded := upload(t, s, "reading-notes.pdf", sample(t, "reading-notes.pdf"))
	var doc Document
	if err := json.Unmarshal(uploaded.Body.Bytes(), &doc); err != nil {
		t.Fatal(err)
	}
	path := "/api/documents/" + doc.ID + "/annotations"
	save := func(x, width float64, quote string) Annotation {
		body, _ := json.Marshal(map[string]any{"kind": "highlight", "quote": quote, "color": "#e6b94c", "location": map[string]any{"type": "pdf", "page": 1, "rects": []annotationRect{{X: x, Y: 0.2, Width: width, Height: 0.02}}}})
		w := request(t, s, "POST", path, bytes.NewReader(body))
		if w.Code != 201 {
			t.Fatalf("save: %d %s", w.Code, w.Body.String())
		}
		var a Annotation
		if err := json.Unmarshal(w.Body.Bytes(), &a); err != nil {
			t.Fatal(err)
		}
		return a
	}
	first := save(0.1, 0.3, "one two")
	duplicate := save(0.1, 0.3, "one two")
	if duplicate.ID != first.ID {
		t.Fatalf("duplicate highlight created a record: %s != %s", first.ID, duplicate.ID)
	}
	merged := save(0.3, 0.3, "two three")
	w := request(t, s, "GET", path, nil)
	var items []Annotation
	if err := json.Unmarshal(w.Body.Bytes(), &items); err != nil {
		t.Fatal(err)
	}
	if len(items) != 1 || merged.ID != first.ID || items[0].Quote != "one two three" {
		t.Fatalf("highlights not merged: %+v", items)
	}
}

func TestHighlightRestartPreservesHistoricalDuplicates(t *testing.T) {
	s := testServer(t)
	var doc Document
	json.Unmarshal(upload(t, s, "reading-notes.pdf", sample(t, "reading-notes.pdf")).Body.Bytes(), &doc)
	for _, id := range []string{"first", "duplicate"} {
		a := pdfUnderline(id, []annotationRect{{0.1, 0.2, 0.3, 0.02}}, "same sentence")
		a.Kind, a.DocumentID = "highlight", doc.ID
		body, _ := json.Marshal(a)
		if _, err := s.Store.DB.Exec("INSERT INTO annotations VALUES(?,?,?)", id, doc.ID, string(body)); err != nil {
			t.Fatal(err)
		}
	}
	root := s.Store.Root
	s.Store.DB.Close()
	store, err := OpenStore(root)
	if err != nil {
		t.Fatal(err)
	}
	defer store.DB.Close()
	var count int
	store.DB.QueryRow("SELECT COUNT(*) FROM annotations WHERE document_id=?", doc.ID).Scan(&count)
	if count != 2 {
		t.Fatalf("historical highlight duplicates changed: %d", count)
	}
}

func pdfUnderline(id string, rects []annotationRect, quote string) Annotation {
	location, _ := json.Marshal(annotationPDFLocation{Type: "pdf", Page: 1, Rects: rects})
	return Annotation{ID: id, DocumentID: "doc", Kind: "underline", Location: location, Quote: quote, Color: "#e6b94c", CreatedAt: now()}
}
func TestUnderlineMergeBoundaries(t *testing.T) {
	a := pdfUnderline("a", []annotationRect{{0.1, 0.2, 0.3, 0.02}}, "阅读原文")
	for _, kind := range []string{"note", "highlight", "bookmark"} {
		b := a
		b.Kind = kind
		if _, ok := mergeAnnotationMark(a, b); ok {
			t.Fatalf("merged %s into underline", kind)
		}
	}
	separate := []Annotation{
		pdfUnderline("disjoint", []annotationRect{{0.6, 0.2, 0.1, 0.02}}, "原文"),
		pdfUnderline("touching", []annotationRect{{0.4, 0.2, 0.1, 0.02}}, "原文"),
		pdfUnderline("other-line", []annotationRect{{0.1, 0.3, 0.3, 0.02}}, "阅读原文"),
	}
	otherPage := a
	otherPage.Location = json.RawMessage(`{"type":"pdf","page":2,"rects":[{"x":0.1,"y":0.2,"width":0.3,"height":0.02}]}`)
	otherDoc := a
	otherDoc.DocumentID = "other"
	separate = append(separate, otherPage, otherDoc)
	for _, b := range separate {
		if _, ok := mergeAnnotationMark(a, b); ok {
			t.Fatalf("merged separate ranges: %+v", b)
		}
	}
	b := pdfUnderline("b", []annotationRect{{0.3, 0.2001, 0.3, 0.02}}, "原文内容")
	merged, ok := mergeAnnotationMark(a, b)
	if !ok || merged.Quote != "阅读原文内容" {
		t.Fatalf("unicode overlap: %+v %v", merged, ok)
	}
}
func TestUnderlineMergeAcrossLines(t *testing.T) {
	a := pdfUnderline("a", []annotationRect{{0.1, 0.2, 0.6, 0.02}, {0.1, 0.3, 0.2, 0.02}}, "Before reading\nUse the outline")
	b := pdfUnderline("b", []annotationRect{{0.2, 0.3, 0.5, 0.02}, {0.1, 0.4, 0.4, 0.02}}, "outline to inspect\nSelect a sentence")
	merged, ok := mergeAnnotationMark(a, b)
	if !ok {
		t.Fatal("cross-line overlap not merged")
	}
	var location annotationPDFLocation
	json.Unmarshal(merged.Location, &location)
	if len(location.Rects) != 3 || math.Abs(location.Rects[1].Width-0.6) > 1e-8 {
		t.Fatalf("lines or coverage lost: %+v", location.Rects)
	}
	if merged.Quote != "Before reading Use the outline to inspect Select a sentence" {
		t.Fatalf("wrong quote: %s", merged.Quote)
	}
}

func TestUnderlineMergeRepeatedPhrase(t *testing.T) {
	a := pdfUnderline("a", []annotationRect{{0.1, 0.2, 0.2, 0.02}}, "word word")
	b := pdfUnderline("b", []annotationRect{{0.2, 0.2, 0.2, 0.02}}, "word word")
	merged, ok := mergeAnnotationMark(a, b)
	if !ok || merged.Quote != "word word word" {
		t.Fatalf("repeated words lost: %q", merged.Quote)
	}
}
func TestUnderlineBridgeAndRestartPreservesHistoricalDuplicates(t *testing.T) {
	s := testServer(t)
	var doc Document
	json.Unmarshal(upload(t, s, "reading-notes.pdf", sample(t, "reading-notes.pdf")).Body.Bytes(), &doc)
	insert := func(a Annotation) {
		a.DocumentID = doc.ID
		body, _ := json.Marshal(a)
		if _, err := s.Store.DB.Exec("INSERT INTO annotations VALUES(?,?,?)", a.ID, doc.ID, string(body)); err != nil {
			t.Fatal(err)
		}
	}
	left := pdfUnderline("left", []annotationRect{{0.1, 0.2, 0.2, 0.02}}, "one two")
	right := pdfUnderline("right", []annotationRect{{0.5, 0.2, 0.2, 0.02}}, "four five")
	bridge := pdfUnderline("bridge", []annotationRect{{0.2, 0.2, 0.4, 0.02}}, "two three four")
	left.Note = "keep this"
	right.Note = "and this"
	insert(left)
	insert(right)
	bridge.DocumentID = doc.ID
	result, err := s.Store.saveAnnotation(bridge)
	if err != nil {
		t.Fatal(err)
	}
	if result.ID != "left" || result.Quote != "one two three four five" || len(result.ReplacedIDs) != 1 || result.ReplacedIDs[0] != "right" || result.Note != "keep this\n\nand this" {
		t.Fatalf("wrong bridge result: %+v", result)
	}
	// Simulate historical duplicates written by the old insertion-only API.
	duplicate := result.Annotation
	duplicate.ID = "old-duplicate"
	insert(duplicate)
	note := left
	note.ID = "note"
	note.Kind = "note"
	note.Note = "Do not remove"
	insert(note)
	root := s.Store.Root
	s.Store.DB.Close()
	store, err := OpenStore(root)
	if err != nil {
		t.Fatal(err)
	}
	defer store.DB.Close()
	var startupCount int
	store.DB.QueryRow("SELECT count(*) FROM annotations").Scan(&startupCount)
	if startupCount != 3 {
		t.Fatalf("startup should preserve historical duplicates: %d", startupCount)
	}
	items, err := store.DB.Query("SELECT body FROM annotations ORDER BY rowid")
	if err != nil {
		t.Fatal(err)
	}
	var records []Annotation
	for items.Next() {
		var body []byte
		items.Scan(&body)
		var a Annotation
		json.Unmarshal(body, &a)
		records = append(records, a)
	}
	items.Close()
	if len(records) != 3 || records[0].ID != "left" || records[2].Note != "Do not remove" {
		t.Fatalf("legacy repair damaged records: %+v", records)
	}
	var count int
	store.DB.QueryRow("SELECT COUNT(*) FROM annotations").Scan(&count)
	if count != 3 {
		t.Fatalf("historical duplicates changed: %d", count)
	}
}
func TestConcurrentUnderlineSaves(t *testing.T) {
	s := testServer(t)
	var doc Document
	json.Unmarshal(upload(t, s, "reading-notes.pdf", sample(t, "reading-notes.pdf")).Body.Bytes(), &doc)
	var wg sync.WaitGroup
	failures := make(chan error, 12)
	for range 12 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			a := pdfUnderline(id(), []annotationRect{{0.1, 0.2, 0.2, 0.02}}, "same text")
			a.DocumentID = doc.ID
			_, err := s.Store.saveAnnotation(a)
			failures <- err
		}()
	}
	wg.Wait()
	close(failures)
	for err := range failures {
		if err != nil {
			t.Fatal(err)
		}
	}
	var count int
	s.Store.DB.QueryRow("SELECT COUNT(*) FROM annotations WHERE document_id=?", doc.ID).Scan(&count)
	if count != 1 {
		t.Fatalf("concurrent duplicate records: %d", count)
	}
}

func TestLinkedAndTranslatedUnderlinesKeepTheirAnchors(t *testing.T) {
	for _, field := range []string{"translation", "sourceAnchors"} {
		a := pdfUnderline("a", []annotationRect{{0.1, 0.2, 0.2, 0.02}}, "first")
		b := pdfUnderline("b", []annotationRect{{0.1, 0.2, 0.2, 0.02}}, "second")
		var location map[string]json.RawMessage
		if err := json.Unmarshal(b.Location, &location); err != nil {
			t.Fatal(err)
		}
		location[field] = json.RawMessage(`{"blockId":"p1-b1"}`)
		b.Location, _ = json.Marshal(location)
		if _, ok := mergeAnnotationMark(a, b); ok {
			t.Fatalf("merged and lost %s anchor", field)
		}
		if _, ok := mergeAnnotationMark(b, a); ok {
			t.Fatalf("merged incompatible %s anchors", field)
		}
	}
}

func TestMarkMetadataCompatibility(t *testing.T) {
	for _, kind := range []string{"highlight", "underline"} {
		for _, tc := range []struct {
			name   string
			change func(*Annotation)
			merge  bool
		}{
			{"different color", func(a *Annotation) { a.Color = "#5b9fe8" }, false},
			{"same color case", func(a *Annotation) { a.Color = "#E6B94C" }, true},
			{"different tags", func(a *Annotation) { a.Tags = []string{"question"} }, false},
			{"different tag order", func(a *Annotation) { a.Tags = []string{"important", "method"} }, true},
			{"linked answer", func(a *Annotation) { a.AnswerID = "answer" }, false},
			{"resolved state", func(a *Annotation) { a.Resolved = true }, false},
		} {
			t.Run(kind+"/"+tc.name, func(t *testing.T) {
				a := pdfUnderline("first", []annotationRect{{.1, .2, .3, .02}}, "one two")
				a.Kind, a.Tags = kind, []string{"method", "important"}
				b := a
				b.ID = "second"
				tc.change(&b)
				_, ok := mergeAnnotationMark(a, b)
				if ok != tc.merge {
					t.Fatalf("merge = %v, want %v", ok, tc.merge)
				}
			})
		}
	}
}

func TestHighlightRestartPreservesClassification(t *testing.T) {
	s := testServer(t)
	var doc Document
	json.Unmarshal(upload(t, s, "reading-notes.pdf", sample(t, "reading-notes.pdf")).Body.Bytes(), &doc)
	expected := map[string]string{}
	for _, item := range []struct{ id, color, tag string }{
		{"first", "#e6b94c", "method"},
		{"different-color", "#5b9fe8", "method"},
		{"different-tag", "#e6b94c", "question"},
		{"duplicate", "#e6b94c", "method"},
	} {
		a := pdfUnderline(item.id, []annotationRect{{.1, .2, .3, .02}}, "same sentence")
		a.Kind, a.DocumentID, a.Color, a.Tags = "highlight", doc.ID, item.color, []string{item.tag}
		a.Note = "Keep the note"
		body, _ := json.Marshal(a)
		if _, err := s.Store.DB.Exec("INSERT INTO annotations VALUES(?,?,?)", a.ID, doc.ID, string(body)); err != nil {
			t.Fatal(err)
		}
		expected[item.id] = string(body)
	}
	root := s.Store.Root
	s.Store.DB.Close()
	store, err := OpenStore(root)
	if err != nil {
		t.Fatal(err)
	}
	defer store.DB.Close()
	actual, err := annotationSnapshot(store.DB, doc.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(actual) != len(expected) {
		t.Fatalf("startup lost highlight classifications: %v", actual)
	}
	for id, body := range expected {
		var want, got Annotation
		json.Unmarshal([]byte(body), &want)
		json.Unmarshal([]byte(actual[id]), &got)
		if got.ID != id || got.Color != want.Color || !reflect.DeepEqual(got.Tags, want.Tags) || got.Note != want.Note || got.Quote != want.Quote {
			t.Fatalf("startup changed classification %s: %+v", id, got)
		}
	}
}
