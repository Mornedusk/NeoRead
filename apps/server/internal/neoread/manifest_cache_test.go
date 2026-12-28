package neoread

import (
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestManifestCache(t *testing.T) {
	s, _, _ := formulaFixture(t)
	path := filepath.Join(s.analysisDir("doc"), "manifest.json")
	first, err := s.cachedLayout("doc")
	if err != nil {
		t.Fatal(err)
	}
	a, _ := s.indexedLayout("doc")
	b, _ := s.indexedLayout("doc")
	block := first.Blocks[0]
	if a.index() != b.index() || a.index().byID[block.ID] != 0 || a.selectPages(PageRange{block.Page, block.Page}).Blocks[0].ID != block.ID {
		t.Fatal("index not shared")
	}
	selected := a.selectIDs([]string{"missing", block.ID, block.ID})
	if len(selected.Blocks) != 1 || selected.Blocks[0].ID != block.ID {
		t.Fatal("wrong subset")
	}
	selected.Blocks[0].ID = "mutated"
	var wg sync.WaitGroup
	for range 12 {
		wg.Go(func() {
			m, err := s.cachedLayout("doc")
			if err != nil || &m.Blocks[0] != &first.Blocks[0] {
				t.Error("snapshot not shared", err)
			}
			copy, err := s.readLayout("doc")
			if err != nil {
				t.Error(err)
				return
			}
			copy.Blocks[0].ID = "mutated"
		})
	}
	wg.Wait()
	if first.Blocks[0].ID == "mutated" {
		t.Fatal("mutable snapshot")
	}
	update := func(pages int, stamp time.Time) {
		t.Helper()
		if err := os.WriteFile(path, []byte(fmt.Sprintf(`{"pages":%d}`, pages)), 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path, stamp, stamp); err != nil {
			t.Fatal(err)
		}
		m, err := s.cachedLayout("doc")
		if err != nil || m.Pages != pages {
			t.Fatal("stale snapshot", m.Pages, err)
		}
	}
	now := time.Now()
	update(1, now)
	update(2, now.Add(time.Second))
	update(33, now.Add(time.Second))
	s.manifests.invalidate("doc")
	update(44, now.Add(time.Second))
	for i := range manifestCapacity {
		if _, err := s.manifests.read(fmt.Sprint(i), path); err != nil {
			t.Fatal(err)
		}
	}
	if len(s.manifests.entries) != manifestCapacity || s.manifests.entries["doc"] != nil {
		t.Fatal("LRU eviction failed")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if _, err := s.manifests.read("0", path); !os.IsNotExist(err) || s.manifests.entries["0"] != nil {
		t.Fatal("deleted file retained")
	}
}

func BenchmarkManifest(b *testing.B) {
	path := filepath.Join(b.TempDir(), "manifest.json")
	m := layoutManifest{Pages: 100}
	for i := range 5000 {
		m.Blocks = append(m.Blocks, PDFBlock{ID: fmt.Sprintf("p1-b%d", i+1), Page: 1, Bounds: pdfPageBounds{Width: 1, Height: 1}, Text: strings.Repeat("x", 400)})
	}
	if err := os.WriteFile(path, []byte(jsonText(m)), 0600); err != nil {
		b.Fatal(err)
	}
	var cache manifestCache
	if _, err := cache.read("doc", path); err != nil {
		b.Fatal(err)
	}
	b.Run("disk", func(b *testing.B) {
		for b.Loop() {
			if _, err := readValidatedLayout(path); err != nil {
				b.Fatal(err)
			}
		}
	})
	b.Run("cached", func(b *testing.B) {
		for b.Loop() {
			snapshot, err := cache.read("doc", path)
			if err != nil {
				b.Fatal(err)
			}
			_ = snapshot.clone()
		}
	})
}

func TestSparseExtremePageRange(t *testing.T) {
	m := layoutManifest{Pages: math.MaxInt, ParsedPages: []int{math.MaxInt, 1}, Blocks: []PDFBlock{{Page: 1, ID: "first"}, {Page: math.MaxInt, ID: "last"}}}
	layout := indexLayout(m)
	span := PageRange{1, math.MaxInt}
	if got := layout.selectPages(span); len(got.Blocks) != 2 || got.Blocks[1].ID != "last" {
		t.Fatal(got)
	}
	if from, _, ok := chapterWindow(&m, nil, 1, math.MaxInt); !ok || from != 2 {
		t.Fatal(from, ok)
	}
	m.ParsedPages = nil
	if _, _, ok := chapterWindow(&m, nil, 1, math.MaxInt); ok {
		t.Fatal("fully parsed")
	}
	if _, ok := span.nextMissing(&m); ok {
		t.Fatal("unexpected gap")
	}
}
