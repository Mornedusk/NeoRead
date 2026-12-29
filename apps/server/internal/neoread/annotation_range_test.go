package neoread

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestTranslationRangeContract(t *testing.T) {
	s, _, m := completedTranslationFixture(t)
	b := m.Blocks[0]
	const raw = "甲😀乙 **结论** $x$。"
	saveExportTranslation(t, s, b, raw)
	base := translationMarkRange{BlockID: b.ID, SourceHash: newTranslation(b).SourceHash, Start: new(3), End: new(4), Quote: "乙"}
	post := func(mark any, status int) Annotation {
		t.Helper()
		body := jsonText(map[string]any{"kind": "note", "quote": "乙", "location": map[string]any{"type": "pdf", "page": 1, "translation": mark}})
		resp := request(t, s, "POST", "/api/documents/doc/annotations", strings.NewReader(body))
		if resp.Code != status {
			t.Fatalf("%s: got %d %s", body, resp.Code, resp.Body.String())
		}
		var a Annotation
		if status == 201 {
			if err := json.Unmarshal(resp.Body.Bytes(), &a); err != nil {
				t.Fatal(err)
			}
		}
		return a
	}
	save := func(part translationMarkRange, status int) Annotation {
		t.Helper()
		return post(translationMark{Ranges: []translationMarkRange{part}}, status)
	}
	a := save(base, 201)
	verified := recoveredMark(t, a).Ranges[0]
	if verified.TargetText != raw || verified.RenderedText != "甲😀乙 结论 $x$。" || verified.SourceText != translationSource(b) {
		t.Fatal(verified)
	}
	for _, change := range []func(*translationMarkRange){
		func(r *translationMarkRange) { r.Start = new(2) },
		func(r *translationMarkRange) { r.End = nil },
		func(r *translationMarkRange) { r.Unresolved = true },
		func(r *translationMarkRange) { r.WholeBlock = true },
		func(r *translationMarkRange) { r.Quote = "甲" },
		func(r *translationMarkRange) { r.Quote = "x"; r.Start = new(9); r.End = new(10) },
	} {
		part := base
		change(&part)
		save(part, 400)
	}
	post(base, 400)
	post(map[string]any{"ranges": []translationMarkRange{base}, "blockId": b.ID}, 400)
	stale := base
	stale.TargetText = "old"
	save(stale, 409)
	stale = base
	stale.SourceHash = "old"
	save(stale, 409)
	whole := base
	whole.WholeBlock = true
	whole.Quote = raw
	whole.Start = nil
	whole.End = nil
	full := save(whole, 201)
	saved := recoveredMark(t, full).Ranges[0]
	if saved.Start != nil || saved.End != nil || !saved.WholeBlock || saved.TargetText != raw {
		t.Fatal(saved)
	}
	a.Kind, full.Kind = "highlight", "highlight"
	for _, pair := range [][2]Annotation{{a, full}, {full, a}} {
		merged, ok := mergeAnnotationMark(pair[0], pair[1])
		if !ok || !recoveredMark(t, merged).Ranges[0].WholeBlock {
			t.Fatal(merged)
		}
	}
}
