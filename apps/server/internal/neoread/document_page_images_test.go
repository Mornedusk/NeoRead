package neoread

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// Two pages containing only vectors, so text retrieval cannot answer the test.
func visualPagesPDF() []byte {
	red := "1 0 0 rg 60 70 m 120 190 l 180 70 l h f 220 70 m 280 190 l 340 70 l h f"
	blue := "0 0 1 rg "
	for _, x := range []int{90, 200, 310} {
		blue += fmt.Sprintf("%d 150 m %d 167 %d 180 %d 180 c %d 180 %d 167 %d 150 c %d 133 %d 120 %d 120 c %d 120 %d 133 %d 150 c h f ", x+30, x+30, x+17, x, x-17, x-30, x-30, x-30, x-17, x, x+17, x+30, x+30)
	}
	objects := []string{"<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>", "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 300] /Resources << >> /Contents 4 0 R >>", fmt.Sprintf("<< /Length %d >>\nstream\n%s\nendstream", len(red), red), "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 300] /Resources << >> /Contents 6 0 R >>", fmt.Sprintf("<< /Length %d >>\nstream\n%s\nendstream", len(blue), blue)}
	var pdf bytes.Buffer
	pdf.WriteString("%PDF-1.4\n")
	offsets := []int{0}
	for i, object := range objects {
		offsets = append(offsets, pdf.Len())
		fmt.Fprintf(&pdf, "%d 0 obj\n%s\nendobj\n", i+1, object)
	}
	xref := pdf.Len()
	fmt.Fprintf(&pdf, "xref\n0 %d\n0000000000 65535 f \n", len(offsets))
	for _, offset := range offsets[1:] {
		fmt.Fprintf(&pdf, "%010d 00000 n \n", offset)
	}
	fmt.Fprintf(&pdf, "trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n", len(offsets), xref)
	return pdf.Bytes()
}

func pageImageFixture(t *testing.T, cached bool) (*Server, *documentAgent) {
	t.Helper()
	s, _ := processingFixture(t)
	s.Token = "test-secret"
	t.Cleanup(s.Close)
	d, _ := s.Store.Document("doc")
	if err := os.WriteFile(s.Store.File(d), visualPagesPDF(), 0600); err != nil {
		t.Fatal(err)
	}
	c, err := s.processing.documentCorpus(t.Context(), "doc", nil)
	if err != nil {
		t.Fatal(err)
	}
	a := &documentAgent{server: s.chat, corpus: c, ctx: t.Context(), ID: id(), canViewPages: true}
	if cached {
		data, _, err := testPNG()
		if err != nil {
			t.Fatal(err)
		}
		for _, page := range []int{1, 2} {
			name, _ := pageImageName(c.Revision, page)
			file := filepath.Join(s.Store.Root, "cache", "doc", "page-images", name)
			if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(file, data, 0600); err != nil {
				t.Fatal(err)
			}
		}
	}
	return s, a
}

func TestPDFPageToolScopeAndEvidence(t *testing.T) {
	s, a := pageImageFixture(t, true)
	for _, args := range []string{`{"pages":[0]}`, `{"pages":[3]}`, `{"pages":[]}`, `{"pages":[1],"path":"/etc/passwd"}`} {
		raw, err := a.call(t.Context(), "read_pdf_pages", json.RawMessage(args))
		if err != nil || !strings.Contains(string(raw), "error") || len(a.Evidence) > 0 {
			t.Fatal("invalid read", string(raw), err)
		}
	}
	raw, err := a.call(t.Context(), "read_pdf_pages", json.RawMessage(`{"pages":[2,1,2]}`))
	if err != nil {
		t.Fatal(err)
	}
	images := resultPageImages(raw)
	if len(images) != 2 || len(a.Evidence) != 2 || images[0].Page != 2 || images[1].Page != 1 {
		t.Fatal("page order or dedup lost", images, a.Evidence)
	}
	for _, page := range images {
		data, err := a.pageImageData(page)
		if err != nil {
			t.Fatal(err)
		}
		if _, err = png.DecodeConfig(bytes.NewReader(data)); err != nil {
			t.Fatal("page image bytes not PNG", err)
		}
	}
	a.prepared, a.sourceTokens = true, pageImageTokens
	bounded, err := a.call(t.Context(), "read_pdf_pages", json.RawMessage(`{"pages":[1,2]}`))
	if err != nil || len(resultPageImages(bounded)) != 2 || !strings.Contains(string(bounded), `"remainingPages":[]`) {
		t.Fatal("estimated image budget dropped requested pages", string(bounded), err)
	}
	coverage := jsonText(a.readingCoverage())
	if !strings.Contains(coverage, `"readPassages":0`) || !strings.Contains(coverage, `"viewedPages":[2,1]`) {
		t.Fatal("images counted as text passages", coverage)
	}
	if err = s.chat.saveDocumentAgentAnswer(t.Context(), a, "图像说明 [S1] [S2]", "codex"); err != nil {
		t.Fatal(err)
	}
	history, _ := s.Store.chatHistory("doc")
	path := "/api/documents/doc/messages/" + history[len(history)-1].ID + "/sources/S1"
	if out := request(t, s, "GET", path, nil); out.Code != 200 {
		t.Fatal("visual citation invalid", out.Code, out.Body.String())
	}
	data, _, err := s.chat.cachedPageImage("doc", a.corpus.Revision, 1)
	if err != nil {
		t.Fatal(err)
	}
	name, _ := pageImageName(a.corpus.Revision, 1)
	if err = os.WriteFile(filepath.Join(s.Store.Root, "cache", "doc", "page-images", name), append(data, 0), 0600); err != nil {
		t.Fatal(err)
	}
	if out := request(t, s, "GET", path, nil); out.Code != 409 {
		t.Fatal("changed image passed citation validation", out.Code)
	}
	refs, err := a.references("图 [S1]")
	if err != nil || !strings.Contains(string(refs), "pageImage") {
		t.Fatal("missing visual citation", string(refs), err)
	}
	if refs, err = a.references("[S99]"); err != nil || string(refs) != "[]" {
		t.Fatalf("unread image citation gained navigation metadata: %s %v", refs, err)
	}
	a.canViewPages = false
	raw, err = a.call(t.Context(), "read_pdf_pages", json.RawMessage(`{"pages":[1]}`))
	if err != nil || !strings.Contains(string(raw), "vision_unavailable") {
		t.Fatal("text model received image", err)
	}

	if status, _ := s.purgeDocument(t.Context(), "doc"); status != 204 {
		t.Fatal("document deletion failed", status)
	}
	if _, err := os.Stat(filepath.Join(s.Store.Root, "cache", "doc", "page-images")); !os.IsNotExist(err) {
		t.Fatal("page image cache survived deletion", err)
	}
}

func TestLivePDFPageRendering(t *testing.T) {
	processor := os.Getenv("NEOREAD_TEST_PAGE_PROCESSOR")
	if processor == "" {
		t.Skip("set NEOREAD_TEST_PAGE_PROCESSOR to the built processor main.mjs")
	}
	node, err := exec.LookPath("node")
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("NEOREAD_NODE", node)
	t.Setenv("NEOREAD_PROCESSOR", processor)
	s, a := pageImageFixture(t, false)
	raw, err := a.call(t.Context(), "read_pdf_pages", json.RawMessage(`{"pages":[2,1]}`))
	if err != nil {
		t.Fatal(err)
	}
	images := resultPageImages(raw)
	if len(images) != 2 {
		t.Fatal(string(raw))
	}
	for _, image := range images {
		data, err := a.pageImageData(image)
		if err != nil {
			t.Fatal(err)
		}
		if image.Width != 800 || image.Height != 600 {
			t.Fatal("wrong page dimensions", image)
		}
		if output := os.Getenv("NEOREAD_TEST_PAGE_OUTPUT"); output != "" {
			if err = os.WriteFile(filepath.Join(output, fmt.Sprintf("neoread-visual-page-%d.png", image.Page)), data, 0600); err != nil {
				t.Fatal(err)
			}
		}
	}
	t.Setenv("NEOREAD_NODE", "")
	if _, err = s.chat.renderDocumentPages(context.Background(), a.corpus, []int{1, 2}); err != nil {
		t.Fatal("cache did not bypass renderer", err)
	}
}
