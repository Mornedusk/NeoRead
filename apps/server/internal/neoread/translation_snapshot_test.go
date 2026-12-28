package neoread

import (
	"path/filepath"
	"testing"
	"time"
)

func TestSnapshotGenerationAndWatermark(t *testing.T) {
	for _, replace := range []bool{false, true} {
		s, _, m := translationFixture(t)
		svc := s.translation
		old := newTranslation(m.Blocks[0])
		old.Status = "running"
		early, stopEarly := svc.feed.register("doc")
		if err := svc.saveTranslation("doc", old); err != nil {
			t.Fatal(err)
		}
		if _, valid, err := svc.translationSnapshot("doc", early); valid || err != nil {
			t.Fatal("commit crossed registration", valid, err)
		}
		stopEarly()
		sub, stop := svc.feed.register("doc")
		defer stop()
		tx, err := s.Store.DB.readers.Begin()
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback()
		if valid, err := svc.pinSnapshot("doc", sub, m, tx); !valid || err != nil {
			t.Fatal(valid, err)
		}
		old.Status = "failed"
		if err := svc.saveTranslation("doc", old); err != nil {
			t.Fatal(err)
		}
		if replace {
			work := t.TempDir()
			next := m.clone()
			next.Blocks[0].Text = "Replacement paragraph."
			for name, body := range map[string]string{"paper.md": "replacement", "manifest.json": jsonText(next)} {
				if err := atomicFile(filepath.Join(work, name), []byte(body)); err != nil {
					t.Fatal(err)
				}
			}
			if err := s.processing.publishLayout(t.Context(), "doc", work, layoutTarget{run: id()}); err != nil {
				t.Fatal(err)
			}
			if _, valid, err := svc.finishSnapshot("doc", sub, m, tx); err != nil || valid {
				t.Fatal("old generation accepted", err)
			}
			if _, open := <-sub.ch; open {
				t.Fatal("stale buffered event")
			}
			snapshot, events, closeStream, err := svc.subscribeTranslations("doc")
			if err != nil {
				t.Fatal(err)
			}
			defer closeStream()
			fresh := newTranslation(next.Blocks[0])
			if snapshot[0].SourceHash != fresh.SourceHash {
				t.Fatal("stale snapshot", snapshot)
			}
			fresh.Status = "complete"
			fresh.Sentences = []TranslationSentence{{Source: next.Blocks[0].Text, Target: "新"}}
			if err := svc.saveTranslation("doc", fresh); err != nil {
				t.Fatal(err)
			}
			select {
			case got := <-events:
				if got.SourceHash != fresh.SourceHash || got.Status != "complete" {
					t.Fatal(got)
				}
			case <-time.After(time.Second):
				t.Fatal("replacement event filtered")
			}
		} else {
			snapshot, valid, err := svc.finishSnapshot("doc", sub, m, tx)
			if err != nil || !valid || snapshot[0].Status != "running" {
				t.Fatal("inconsistent snapshot", snapshot, err)
			}
			select {
			case got := <-sub.ch:
				if got.Status != "failed" {
					t.Fatal(got)
				}
			case <-time.After(time.Second):
				t.Fatal("missing post-snapshot commit")
			}
		}
	}
}
