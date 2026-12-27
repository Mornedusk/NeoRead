package neoread

import (
	"bytes"
	"image"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"net/http"
	"os"
	"path/filepath"
)

const coverResource = "neoread-cover"

const maxCoverBytes = 2 << 20

// pdfCoverPath holds the first-page rendering uploaded by the renderer;
// NeoRead's server has no PDF rasterizer of its own.
func (s *libraryService) pdfCoverPath(id string) string {
	return filepath.Join(s.Store.Root, "cache", id, "cover", "first-page.jpg")
}

func (s *libraryService) documentCover(w http.ResponseWriter, r *http.Request, d Document) {
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Content-Type", "image/jpeg")
	http.ServeFile(w, r, s.pdfCoverPath(d.ID))
}

// saveDocumentCover stores the renderer's JPEG of a PDF's first page.
func (s *libraryService) saveDocumentCover(w http.ResponseWriter, r *http.Request) {
	d, err := s.Store.Document(r.PathValue("id"))
	if err != nil {
		fail(w, 404, "文档不存在")
		return
	}
	if d.Type != "pdf" {
		fail(w, 400, "只有 PDF 需要上传封面")
		return
	}
	data, err := io.ReadAll(io.LimitReader(r.Body, maxCoverBytes+1))
	if err != nil || len(data) > maxCoverBytes {
		fail(w, 413, "封面图片过大")
		return
	}
	config, format, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || format != "jpeg" || config.Width < 1 || config.Height < 1 || config.Width > 2000 || config.Height > 3000 {
		fail(w, 400, "封面须为不超过 2000×3000 的 JPEG 图片")
		return
	}
	path := s.pdfCoverPath(d.ID)
	if err = os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		fail(w, 500, "无法保存封面")
		return
	}
	part := path + ".part"
	if err = os.WriteFile(part, data, 0600); err == nil {
		err = os.Rename(part, path)
	}
	if err != nil {
		_ = os.Remove(part)
		fail(w, 500, "无法保存封面")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
