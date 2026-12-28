package neoread

import (
	"context"
	"errors"
	"neoread.local/server/internal/fault"
	"neoread.local/server/internal/harness"
	"strings"
	"testing"
)

func TestJSONLFramingIndependentOfChunks(t *testing.T) {
	a := translationParagraph{BlockID: "p1-b1", SourceHash: "one", Source: "One."}
	b := translationParagraph{BlockID: "p1-b2", SourceHash: "two", Source: "Two."}
	batch := translationBatch{Paragraphs: []translationParagraph{a, b}}
	first := translationParagraphLine(a)
	tail := strings.TrimSuffix(translationParagraphLine(b), "\n")
	data := first + first + tail
	decode := func(parts ...string) string {
		t.Helper()
		d := newTranslationJSONL(batch)
		var all []TranslationBlock
		for _, part := range parts {
			rows, err := d.feed(part)
			if err != nil {
				t.Fatal(err)
			}
			all = append(all, rows...)
		}
		if len(all) != 1 || all[0].BlockID != a.BlockID {
			t.Fatal("duplicate accepted or tail saved early", all)
		}
		end, err := d.finish()
		if err != nil || len(end) != 1 || end[0].BlockID != b.BlockID {
			t.Fatal("missing EOF", end, err)
		}
		return jsonText(append(all, end...))
	}
	want := decode(data)
	for i := 0; i <= len(data); i++ {
		if got := decode(data[:i], data[i:]); got != want {
			t.Fatal("split changed frame", i)
		}
	}
	var parts []string
	for i := 0; i < len(data); i++ {
		parts = append(parts, data[i:i+1])
	}
	if got := decode(parts...); got != want {
		t.Fatal("bytewise decoding changed output")
	}
}

func TestJSONLByteLimit(t *testing.T) {
	p := translationParagraph{BlockID: "p1-b1", Source: "One."}
	raw := strings.TrimSuffix(translationParagraphLine(p), "\n")
	line := raw + strings.Repeat(" ", maxTranslationLineBytes-len(raw))
	for _, extra := range []string{"", " "} {
		for _, end := range []string{"", "\n"} {
			data := line + extra + end
			for _, step := range []int{len(data), len(line), len(line) - 1, 1} {
				d := newTranslationJSONL(translationBatch{Paragraphs: []translationParagraph{p}})
				var err error
				for i := 0; i < len(data) && err == nil; i += step {
					_, err = d.feed(data[i:min(len(data), i+step)])
				}
				if err == nil {
					_, err = d.finish()
				}
				if extra == "" {
					if err != nil || !d.received[p.BlockID] {
						t.Fatal("boundary rejected", step, err)
					}
				} else if !errors.Is(err, errTranslationLineLimit) || len(d.received) != 0 {
					t.Fatal("oversize accepted", step, err)
				}
			}
		}
	}
}

func TestJSONLStructuredReasons(t *testing.T) {
	p := translationParagraph{BlockID: "p1-b1", Source: "A completely different source sentence."}
	d := newTranslationJSONL(translationBatch{Paragraphs: []translationParagraph{p}})
	for input, code := range map[string]string{
		`{"blockId":"p1-b1","sentences":[{"source":"X","target":"Y"}]}`: "source_mismatch",
		`{"blockId":"p1-b1","sentences":[]}`:                            "invalid_output",
	} {
		if _, err := d.feed(input + "\n"); err != nil || d.invalid[p.BlockID].code != code {
			t.Fatal(err, d.invalid)
		}
	}
	if items, err := d.feed(translationParagraphLine(p)); err != nil || len(items) != 1 || len(d.invalid) != 0 {
		t.Fatal(err, items, d.invalid)
	}
}

func TestJSONLCommitFailureNeverCountsUnwrittenRows(t *testing.T) {
	for _, replace := range []bool{true, false} {
		s, _, m := translationFixture(t)
		if replace {
			for _, b := range m.Blocks {
				row := newTranslation(b)
				row.Status, row.Sentences = "complete", []TranslationSentence{{Source: b.Text, Target: "old"}}
				if _, err := s.Store.DB.Exec("INSERT INTO translation_previous VALUES(?,?,?,?)", "doc", row.BlockID, row.SourceHash, jsonText(row)); err != nil {
					t.Fatal(err)
				}
			}
		}
		if _, err := s.Store.DB.Exec(`CREATE TRIGGER reject_second BEFORE INSERT ON translations WHEN NEW.block_id='p1-b2' BEGIN SELECT RAISE(FAIL,'disk failure'); END`); err != nil {
			t.Fatal(err)
		}
		progress := 0
		service := &GenerationService{primary: "codex", harness: adapterFunc(func(ctx context.Context, req harness.Request, emit func(harness.Event) error) (harness.Result, error) {
			text := translationLine(m.Blocks[0]) + strings.TrimSuffix(translationLine(m.Blocks[1]), "\n")
			if err := emit(harness.Event{Text: text}); err != nil {
				return harness.Result{}, err
			}
			if replace && progress != 0 || !replace && progress != 1 {
				t.Fatal("wrong commit time", replace, progress)
			}
			return harness.Result{Text: text, FinishReason: "stop"}, nil
		})}
		a, err := s.translation.translationAttempt(t.Context(), Document{ID: "doc"}, m, translationBatch{Paragraphs: m.translationParagraphs()}, service, func() { progress++ })
		if fault.KindOf(err) != fault.ErrorSave || progress != 1 || len(a.decoder.received) != 2 || len(a.committed) != 1 || !a.committed["p1-b1"] {
			t.Fatal(err, progress, a)
		}
		visible, err := s.visibleTranslations("doc", m)
		if err != nil || visible[0].Status != "complete" || (replace && visible[1].Sentences[0].Target != "old") || (!replace && visible[1].Status == "complete") {
			t.Fatal(err, visible)
		}
	}
}
