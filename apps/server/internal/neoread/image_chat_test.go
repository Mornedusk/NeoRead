package neoread

import (
	"bytes"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func imageFixture(t *testing.T) (*Server, []byte) {
	t.Helper()
	s, _ := processingFixture(t)
	s.Token = "test-secret"
	data, _, err := testPNG()
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(s.analysisDir("doc"), "assets", "p1-b1.png"), data, 0600); err != nil {
		t.Fatal(err)
	}
	return s, data
}
func TestBlockImageAuthorizationAndBoundaries(t *testing.T) {
	s, data := imageFixture(t)
	good := request(t, s, "GET", "/pub/test-secret/doc/assets/p1-b1.png", nil)
	if good.Code != 200 || good.Header().Get("Content-Type") != "image/png" || !bytes.Equal(good.Body.Bytes(), data) {
		t.Fatal("image resource failed", good.Code)
	}
	for _, path := range []string{"/pub/wrong/doc/assets/p1-b1.png", "/pub/test-secret/doc/assets/p1-b2.png", "/pub/test-secret/missing/assets/p1-b1.png"} {
		if res := request(t, s, "GET", path, nil); res.Code == 200 {
			t.Fatal("invalid resource accepted", path)
		}
	}
	if _, _, err := s.readBlockImage("doc", "../../ai-connections"); err == nil {
		t.Fatal("path accepted")
	}
	external := filepath.Join(t.TempDir(), "outside.png")
	os.WriteFile(external, data, 0600)
	asset := filepath.Join(s.analysisDir("doc"), "assets", "p1-b1.png")
	os.Remove(asset)
	if err := os.Symlink(external, asset); err != nil {
		if runtime.GOOS == "windows" && os.IsPermission(err) {
			t.Skip("symlink creation requires Windows privilege")
		}
		t.Fatal(err)
	}
	if _, _, err := s.readBlockImage("doc", "p1-b1"); err == nil {
		t.Fatal("symlink escaped analysis root")
	}
}
func TestImageChatRejectsInvalidInput(t *testing.T) {
	s, _ := imageFixture(t)
	for _, ids := range []string{`["../secret"]`, `["p1-b2"]`, `["p1-b1","p1-b1","p1-b1","p1-b1","p1-b1"]`} {
		res := request(t, s, "POST", "/api/documents/doc/chat", strings.NewReader(`{"provider":"codex","prompt":"Explain","context":"","attachments":`+ids+`}`))
		if res.Code != 400 {
			t.Fatalf("expected rejection: %d %s", res.Code, res.Body.String())
		}
	}
	var count int
	if err := s.Store.DB.QueryRow("SELECT count(*) FROM messages").Scan(&count); err != nil || count != 0 {
		t.Fatal("failed validation stored a message")
	}
}

func TestImageParagraphsUseReadingOrderWithoutCaptionClassification(t *testing.T) {
	blocks := []PDFBlock{
		{ID: "far", Page: 1, Label: "text", Text: "too far"},
		{ID: "before", Page: 1, Label: "text", Text: "Table 5: experimental conditions"},
		{ID: "footer", Page: 1, Label: "footer", Text: "footer"},
		{ID: "image", Page: 2, Label: "chart", Image: "asset.png"},
		{ID: "formula", Page: 2, Label: "display_formula", Text: "formula"},
		{ID: "number", Page: 2, Label: "formula_number", Text: "(1)"},
		{ID: "other", Page: 2, Label: "image", Text: "other image text"},
		{ID: "empty", Page: 2, Label: "text", Text: " "},
		{ID: "after", Page: 2, Label: "text", Text: "Figure 5: interpretation"},
		{ID: "last", Page: 2, Label: "text", Text: "also too far"},
	}
	got := imageParagraphs(blocks, "image")
	for _, want := range []string{"图片前一段原文：\n第 1 页：Table 5: experimental conditions", "图片后一段原文：\n第 2 页：Figure 5: interpretation"} {
		if !strings.Contains(got, want) {
			t.Fatalf("missing neighboring paragraph: %s", got)
		}
	}
	for _, excluded := range []string{"too far", "footer", "formula", "other image text", "(1)"} {
		if strings.Contains(got, excluded) {
			t.Fatalf("unexpected context: %s", got)
		}
	}
	if imageParagraphs(blocks, "missing") != "" {
		t.Fatal("invented context for missing block")
	}
	if got := imageParagraphs(blocks[3:4], "image"); got != "" {
		t.Fatal("invented missing neighbors", got)
	}
	if got := imageParagraphs(blocks[3:], "image"); strings.Contains(got, "图片前一段") || !strings.Contains(got, "图片后一段") {
		t.Fatal("incorrect start boundary", got)
	}
	if got := imageParagraphs(blocks[:4], "image"); !strings.Contains(got, "图片前一段") || strings.Contains(got, "图片后一段") {
		t.Fatal("incorrect end boundary", got)
	}
}

func TestImagePositionsReuseOnlySamePublication(t *testing.T) {
	blocks := make([]PDFBlock, 5000)
	blocks[4999] = PDFBlock{ID: "p1-b1", Image: "old.png"}
	index := imagePositions("doc", blocks)
	if index["p1-b1"] != 4999 || len(index) != 1 {
		t.Fatal(index)
	}
	if allocs := testing.AllocsPerRun(100, func() { _ = imagePositions("doc", blocks)["missing"] }); allocs != 0 {
		t.Fatal(allocs)
	}
	next := []PDFBlock{{ID: "p1-b1", Image: "new.png"}}
	if i, ok := imagePositions("doc", next)["p1-b1"]; !ok || i != 0 {
		t.Fatal(i)
	}
}
