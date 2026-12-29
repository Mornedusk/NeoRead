package neoread

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func waitLayoutProgress(t *testing.T, s *Server, done int, complete bool) processingView {
	t.Helper()
	deadline := time.Now().Add(25 * time.Second)
	for {
		v := processingSnapshot(t, s)
		if v.Status == "failed" || time.Now().After(deadline) {
			t.Fatalf("waiting for %d: %+v", done, v)
		}
		if v.PagesDone == done && (complete && !v.Reparsing && v.Phase != "learning" || !complete && v.Status == "running") {
			return v
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestCheckpointedLayoutPauseRestart(t *testing.T) {
	for _, tc := range []struct {
		kind         string
		pages, pause int
	}{
		{"learning", 75, 32}, {"reparse", 75, 32}, {"reparse", 470, 122},
	} {
		t.Run(fmt.Sprintf("%s-%d", tc.kind, tc.pages), func(t *testing.T) {
			s, p := processingFixture(t)
			s.Token = "test-secret"
			prepareReparseDocument(t, s)
			dir := s.analysisDir("doc")
			old, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
			if err != nil {
				t.Fatal(err)
			}
			work := filepath.Join(filepath.Dir(dir), "analysis-work")
			if tc.kind == "reparse" {
				work = filepath.Join(filepath.Dir(dir), "retranslation-layout-work")
				p.Phase, p.Status = "ready", "complete"
			} else {
				if err = os.RemoveAll(dir); err != nil {
					t.Fatal(err)
				}
				limit := 0
				p.AutoTranslateMaxPages = &limit
			}
			if err = s.Store.saveProcessing(p); err != nil {
				t.Fatal(err)
			}
			fresh := layoutManifest{Pages: tc.pages}
			for page := 1; page <= fresh.Pages; page++ {
				b := PDFBlock{Page: page, ID: fmt.Sprintf("p%d-b1", page), Label: "text", Text: "Original text.", Bounds: pdfPageBounds{Width: 1, Height: 1}}
				if page%30 == 1 {
					b.Label = "chart"
					b.Image = "assets/" + b.ID + ".png"
				}
				fresh.Blocks = append(fresh.Blocks, b)
			}
			log := reparseFixture(t, fresh)
			t.Setenv("NEOREAD_REPARSE_PAUSE_PAGE", strconv.Itoa(tc.pause))
			if tc.kind == "reparse" {
				queueReparseForTest(t, s, "doc")
			}
			stop := s.processing.start(t.Context())
			defer stop()
			v := waitLayoutProgress(t, s, tc.pause, false)
			if v.PagesTotal != tc.pages || v.Telemetry == nil || v.Telemetry.Layout == nil {
				t.Fatal(v)
			}
			curve := v.Telemetry.Layout
			if curve.Samples[len(curve.Samples)-1].Done != tc.pause || curve.Samples[0].Done != 0 {
				t.Fatal(curve)
			}
			v = controlRequest(t, s, stageLayout, "pause")
			stop()
			durable := (tc.pause - 1) / bookLayoutPages * bookLayoutPages
			if v.Status != "paused" || !v.isPaused(stageLayout) || v.PagesDone != durable || v.PagesTotal != tc.pages || v.Reparsing != (tc.kind == "reparse") {
				t.Fatal(v)
			}
			m, err := readValidatedLayout(filepath.Join(work, "manifest.json"))
			if err != nil || len(m.ParsedPages) != durable || m.Pages != tc.pages || len(m.Blocks) != durable {
				t.Fatal("checkpoint", m.ParsedPages, err)
			}
			for i, n := range m.ParsedPages {
				if n != i+1 {
					t.Fatal(m.ParsedPages)
				}
			}
			if _, err = os.Stat(filepath.Join(work, "batch")); !errors.Is(err, os.ErrNotExist) {
				t.Fatal("unfinished batch retained", err)
			}
			if _, err = os.Stat(filepath.Join(work, "checkpoint.json")); err != nil {
				t.Fatal(err)
			}
			published, err := os.ReadFile(filepath.Join(dir, "manifest.json"))
			if tc.kind == "reparse" {
				if err != nil || !bytes.Equal(published, old) {
					t.Fatal("replaced the published layout during pause", err)
				}
			} else if !errors.Is(err, os.ErrNotExist) {
				t.Fatal("published a partial layout", err)
			}
			if err = os.WriteFile(log+".continue", nil, 0600); err != nil {
				t.Fatal(err)
			}
			store, err := OpenStore(s.Store.Root)
			if err != nil {
				t.Fatal(err)
			}
			defer store.DB.Close()
			reopened := NewServer(store, "test-secret", "")
			defer reopened.Close()
			defer reopened.processing.start(t.Context())()
			if v = processingSnapshot(t, reopened); v.Status != "paused" || v.PagesDone != durable || !v.isPaused(stageLayout) {
				t.Fatal(v)
			}
			if v = controlRequest(t, reopened, stageLayout, "resume"); v.Status != "queued" || v.PagesDone != durable || v.Paused != nil {
				t.Fatal(v)
			}
			v = waitLayoutProgress(t, reopened, tc.pages, true)
			if v.PagesTotal != tc.pages || v.Enabled || !v.ManualTranslation {
				t.Fatal(v)
			}
			final, err := reopened.readLayout("doc")
			if err != nil || len(final.ParsedPages) != 0 || len(final.Blocks) != tc.pages || final.Pages != tc.pages {
				t.Fatal("missing pages", err)
			}
			if _, err = os.Stat(work); !errors.Is(err, os.ErrNotExist) {
				t.Fatal("published work retained", err)
			}
			paper, err := os.ReadFile(filepath.Join(dir, "paper.md"))
			if err != nil {
				t.Fatal(err)
			}
			var want strings.Builder
			for from := 1; from <= tc.pages; from += bookLayoutPages {
				to := min(tc.pages, from+bookLayoutPages-1)
				fmt.Fprintf(&want, "%d-%d\n", from, to)
				if from == durable+1 {
					fmt.Fprintf(&want, "%d-%d\n", from, to)
				}
				b := final.Blocks[from-1]
				if b.Page != from || b.Image == "" || bytes.Count(paper, []byte(b.Image)) != 1 {
					t.Fatal("broken paper link", b)
				}
				if _, err = os.Stat(filepath.Join(dir, b.Image)); err != nil {
					t.Fatal(err)
				}
			}
			if calls, err := os.ReadFile(log); err != nil || string(calls) != want.String() {
				t.Fatalf("got %q, want %q (%v)", calls, want.String(), err)
			}
		})
	}
}

func TestCheckpointedLayoutRebuildsInvalidWork(t *testing.T) {
	for _, reason := range []string{"source", "manifest", "gap", "image", "paper"} {
		t.Run(reason, func(t *testing.T) {
			s, p := processingFixture(t)
			prepareReparseDocument(t, s)
			d, err := s.Store.ActiveDocument("doc")
			if err != nil {
				t.Fatal(err)
			}
			work := filepath.Join(t.TempDir(), "work")
			fixture := layoutManifest{Pages: 7}
			log := reparseFixture(t, fixture)
			put := func(name, data string) {
				t.Helper()
				if err := atomicFile(filepath.Join(work, name), []byte(data)); err != nil {
					t.Fatal(err)
				}
			}
			put("checkpoint.json", jsonText("current"))
			put("obsolete", "")
			put(batchPaper(1), "stale")
			old := layoutManifest{Pages: 75}
			for i := 1; i <= 30; i++ {
				old.ParsedPages = append(old.ParsedPages, i)
			}
			switch reason {
			case "source":
				put("checkpoint.json", jsonText("other"))
			case "gap":
				old.ParsedPages[29] = 31
			case "image":
				old.Blocks = []PDFBlock{{ID: "p1-b1", Page: 1, Bounds: pdfPageBounds{Width: 1, Height: 1}, Image: "assets/p1-b1.png"}}
			case "paper":
				if err = os.Remove(filepath.Join(work, batchPaper(1))); err != nil {
					t.Fatal(err)
				}
			}
			put("manifest.json", jsonText(old))
			if reason == "manifest" {
				put("manifest.json", "{")
			}
			if err = s.processing.runCheckpointedLayout(t.Context(), d, work, "current", &p); err != nil {
				t.Fatal(err)
			}
			if calls, err := os.ReadFile(log); err != nil || string(calls) != "1-30\n" {
				t.Fatal(string(calls), err)
			}
			for _, name := range []string{"obsolete", "checkpoint.json", "batch"} {
				if _, err = os.Stat(filepath.Join(work, name)); !errors.Is(err, os.ErrNotExist) {
					t.Fatal(name, err)
				}
			}
			m, err := readValidatedLayout(filepath.Join(work, "manifest.json"))
			if err != nil || m.Pages != 7 || len(m.ParsedPages) != 0 || p.PagesDone != 7 || p.PagesTotal != 7 {
				t.Fatal(m, p, err)
			}
		})
	}
}
