package neoread

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLayoutPublicationPreflight(t *testing.T) {
	for _, tc := range []string{"oversize", "missing-page", "empty-range", "duplicate", "page-id", "outside", "bounds", "missing-image", "interrupted", "success"} {
		t.Run(tc, func(t *testing.T) {
			s, _ := processingFixture(t)
			dir := s.analysisDir("doc")
			work := t.TempDir()
			write := func(dir, name, data string) {
				t.Helper()
				if err := atomicFile(filepath.Join(dir, name), []byte(data)); err != nil {
					t.Fatal(err)
				}
			}
			old := PDFBlock{Page: 1, ID: "p1-b1", Image: "assets/p1-b1.png", Bounds: pdfPageBounds{Height: 1, Width: 1}}
			fresh := old
			fresh.Page, fresh.ID, fresh.Image = 2, "p2-b1", "assets/p2-b1.png"
			current := layoutManifest{Pages: 3, ParsedPages: []int{1}, Blocks: []PDFBlock{old}}
			added := layoutManifest{Pages: 3, ParsedPages: []int{2, 3}, Blocks: []PDFBlock{fresh}}
			target := layoutTarget{span: PageRange{2, 3}}
			switch tc {
			case "oversize":
				current.Blocks[0].Text = strings.Repeat("a", maxLayoutBytes/2)
				added.Blocks[0].Text = current.Blocks[0].Text
			case "missing-page":
				added.ParsedPages = []int{2}
			case "empty-range":
				added.ParsedPages = nil
			case "duplicate":
				added.Blocks = append(added.Blocks, fresh)
			case "page-id":
				added.Blocks[0].Page = 3
			case "outside":
				added.Blocks[0] = old
			case "bounds":
				added.Blocks[0].Bounds.X = 0.2
			case "interrupted":
				// Fail between copying a same-ID crop and replacing the manifest.
				added.ParsedPages = nil
				added.Blocks[0] = old
				target = layoutTarget{run: id()}
				write(work, old.Image, "new")
				write(work, "paper.md", "new paper")
				if err := os.Mkdir(filepath.Join(dir, "paper.md"), 0700); err != nil {
					t.Fatal(err)
				}
			}
			encode := func(m layoutManifest) string {
				return strings.ReplaceAll(jsonText(m), `"bounds":`, `"members":[1,2],"order":9,"confidence":0.98,"bounds":`)
			}
			before := encode(current)
			write(dir, "manifest.json", before)
			write(dir, old.Image, "old")
			write(work, "manifest.json", encode(added))
			if tc != "missing-image" {
				write(work, fresh.Image, "new")
			}
			if _, err := s.cachedLayout("doc"); err != nil {
				t.Fatal(err)
			}
			err := s.processing.publishLayout(t.Context(), "doc", work, target)
			if b, e := os.ReadFile(filepath.Join(dir, old.Image)); e != nil || string(b) != "old" {
				t.Fatal("old crop overwritten", e)
			}
			after, e := os.ReadFile(filepath.Join(dir, "manifest.json"))
			if e != nil {
				t.Fatal(e)
			}
			if tc != "success" {
				if err == nil || !bytes.Equal(after, []byte(before)) {
					t.Fatal("published invalid draft", err)
				}
				if _, e = os.Stat(filepath.Join(work, "manifest.json")); e != nil {
					t.Fatal("work removed", e)
				}
				if tc == "oversize" && !strings.Contains(err.Error(), "过大") {
					t.Fatal(err)
				}
				return
			}
			m, e := s.cachedLayout("doc")
			if err != nil || e != nil || len(m.Blocks) != 2 || m.Blocks[1].Image == fresh.Image || bytes.Count(after, []byte("confidence")) != 2 {
				t.Fatal("lost fields or stale cache", err, e)
			}
			if b, e := os.ReadFile(filepath.Join(dir, m.Blocks[1].Image)); e != nil || string(b) != "new" {
				t.Fatal(e)
			}
		})
	}
}

func TestLayoutReadErrors(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "manifest.json")
	if _, err := readValidatedLayout(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := readValidatedLayout(path); !errors.Is(err, errInvalidLayout) {
		t.Fatal(err)
	}
	if _, err := readValidatedLayout(dir); err == nil || errors.Is(err, errInvalidLayout) || errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
}
