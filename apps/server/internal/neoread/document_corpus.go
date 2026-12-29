package neoread

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"neoread.local/server/internal/fault"
	"neoread.local/server/internal/runtimeenv"
)

const corpusVersion = "document-text-v3"

var errCorpusBusy = errors.New("全文检索索引正在准备，请稍后重试")

type corpusCoverage struct {
	Status          string   `json:"status"`
	TotalUnits      int      `json:"totalUnits"`
	SearchableUnits int      `json:"searchableUnits"`
	Missing         []string `json:"missingRanges"`
	Warnings        []string `json:"warnings"`
}
type documentPassage struct {
	ID        string          `json:"blockId"`
	Section   string          `json:"sectionId"`
	Label     string          `json:"label"`
	Text      string          `json:"text"`
	Location  json.RawMessage `json:"location"`
	Precision string          `json:"precision"`
}
type documentCorpus struct {
	DocumentID     string            `json:"-"`
	Fingerprint    string            `json:"-"`
	OCRFingerprint string            `json:"ocrFingerprint,omitempty"`
	Revision       string            `json:"corpusRevision"`
	Coverage       corpusCoverage    `json:"coverage"`
	Passages       []documentPassage `json:"passages"`
}

// Keep the file identity portable across library moves. The second part of
// the corpus identity describes exactly the OCR overlay used by pdfCorpus.
func (s *documentAccess) corpusLayout(db translationQuery, doc string) (*layoutManifest, string, error) {
	m, err := s.cachedLayout(doc)
	if err != nil {
		// An unavailable layout uses the PDF text extractor.
		return nil, "", nil
	}
	for _, b := range m.Blocks {
		if b.OCR {
			m = m.clone()
			if err := applyOCRRows(db, doc, m.Blocks); err != nil {
				return nil, "", err
			}
			break
		}
	}
	var overlay [][2]string
	for _, b := range m.Blocks {
		if b.ocrText != "" {
			overlay = append(overlay, [2]string{b.ID, b.ocrText})
		}
	}
	if len(overlay) == 0 {
		return &m, "", nil
	}
	return &m, sourceKey(jsonText(overlay)), nil
}

func (s *documentAccess) corpusFingerprint(d Document) (string, error) {
	return s.corpusFingerprintAt(d, s.Store.Root)
}

func (s *documentAccess) corpusFingerprintAt(d Document, logicalRoot string) (string, error) {
	paths := []string{s.Store.File(d)}
	paths = append(paths, filepath.Join(s.analysisDir(d.ID), "manifest.json"))
	var parts []string
	for _, p := range paths {
		info, e := os.Stat(p)
		if e == nil {
			rel, err := filepath.Rel(s.Store.Root, p)
			if err != nil {
				return "", err
			}
			parts = append(parts, fmt.Sprintf("%s:%d:%d", filepath.Join(logicalRoot, rel), info.Size(), info.ModTime().UnixNano()))
		} else if !os.IsNotExist(e) {
			return "", e
		}
	}
	version := corpusVersion
	return sourceKey(version + "\n" + strings.Join(parts, "\n")), nil
}
func (s *processingService) documentCorpus(ctx context.Context, documentID string, preparing func() error) (*documentCorpus, error) {
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	d, err := s.Store.Document(documentID)
	if err != nil || d.Type != "pdf" || d.DeletedAt != "" {
		return nil, fault.New(fault.ErrorCanceled, "文档已不可用")
	}
	fingerprint, err := s.corpusFingerprint(d)
	if err != nil {
		return nil, err
	}
	layout, overlay, err := s.corpusLayout(s.Store.DB, d.ID)
	if err != nil {
		return nil, err
	}
	var body string
	if err = s.Store.DB.QueryRowContext(ctx, "SELECT body FROM document_corpora WHERE document_id=? AND fingerprint=?", d.ID, fingerprint).Scan(&body); err == nil {
		var c documentCorpus
		if json.Unmarshal([]byte(body), &c) == nil && c.OCRFingerprint == overlay {
			c.DocumentID = d.ID
			c.Fingerprint = fingerprint
			return &c, nil
		}
	}
	if !s.corpusMu.TryLock() {
		return nil, errCorpusBusy
	}
	defer s.corpusMu.Unlock()
	if preparing != nil {
		if err = preparing(); err != nil {
			return nil, err
		}
	}
	c := &documentCorpus{DocumentID: d.ID, Fingerprint: fingerprint, OCRFingerprint: overlay, Coverage: corpusCoverage{Status: "ready", Missing: []string{}, Warnings: []string{}}}
	err = s.pdfCorpus(ctx, d, c, layout)
	if err != nil {
		return nil, err
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	return s.publishCorpus(ctx, d, c)
}

func (s *processingService) publishCorpus(ctx context.Context, d Document, c *documentCorpus) (*documentCorpus, error) {
	raw, _ := json.Marshal(c)
	if len(raw) > 32<<20 {
		return nil, fault.New(fault.ErrorLimit, "文档原文索引超过限制")
	}
	c.Revision = sourceKey(string(raw))
	for i := range c.Passages {
		c.Passages[i].ID = c.Revision[:12] + fmt.Sprintf("-%d", i+1)
	}
	raw, _ = json.Marshal(c)
	tx, err := s.Store.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	// Compare on the same writer snapshot that replaces both indexes. A
	// subsequent OCR commit invalidates this publication and requeues the job.
	fingerprint, err := s.corpusFingerprint(d)
	if err != nil {
		return nil, err
	}
	_, overlay, err := s.corpusLayout(tx, d.ID)
	if err != nil {
		return nil, err
	}
	if fingerprint != c.Fingerprint || overlay != c.OCRFingerprint {
		return nil, errCorpusBusy
	}
	if _, err = tx.ExecContext(ctx, "DELETE FROM document_passages_fts WHERE document_id=?", d.ID); err != nil {
		return nil, err
	}
	for _, p := range c.Passages {
		if _, err = tx.ExecContext(ctx, "INSERT INTO document_passages_fts(document_id,revision,block_id,content) VALUES(?,?,?,?)", d.ID, c.Revision, p.ID, p.Text); err != nil {
			return nil, err
		}
	}
	if _, err = tx.ExecContext(ctx, "INSERT INTO document_corpora(document_id,fingerprint,revision,body) VALUES(?,?,?,?) ON CONFLICT(document_id) DO UPDATE SET fingerprint=excluded.fingerprint,revision=excluded.revision,body=excluded.body", d.ID, fingerprint, c.Revision, string(raw)); err != nil {
		return nil, err
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	return c, nil
}

func invalidateOCRCorpus(tx *sql.Tx, doc string) error {
	result, err := tx.Exec("DELETE FROM document_corpora WHERE document_id=?", doc)
	if err != nil {
		return err
	}
	if n, err := result.RowsAffected(); err != nil {
		return err
	} else if n > 0 {
		if _, err := tx.Exec("DELETE FROM document_passages_fts WHERE document_id=?", doc); err != nil {
			return err
		}
	}
	return queueCorpus(tx, doc)
}

func queueCorpus(db processingWriter, documentID string) error {
	_, err := db.Exec("INSERT INTO document_corpus_jobs(document_id,status) VALUES(?,'queued') ON CONFLICT(document_id) DO UPDATE SET status='queued'", documentID)
	return err
}

func (s *Store) queueDocumentCorpus(documentID string) error {
	return queueCorpus(s.DB, documentID)
}

// Use the existing processing lifetime and document cancellation registry. Jobs
// survive restart, but failed preparations are retried only on import, parsing
// or a chat request, rather than spinning once a second.
func (s *processingService) corpusWorker(ctx context.Context) {
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
		var documentID string
		// Avoid extracting PDF text while its existing layout pass is queued or
		// running. Paused/failed layout and manual books can index without it.
		err := s.Store.DB.QueryRowContext(ctx, `SELECT j.document_id FROM document_corpus_jobs j
 JOIN documents d ON d.id=j.document_id LEFT JOIN document_processing p ON p.document_id=d.id
 WHERE j.status='queued' AND d.deleted_at='' AND d.type='pdf' AND NOT
 (COALESCE(p.phase,'')='learning' AND p.status IN ('queued','running'))
 ORDER BY j.rowid LIMIT 1`).Scan(&documentID)
		if err != nil {
			continue
		}
		work, finish, err := s.beginDocumentTask(ctx, documentID)
		if err != nil {
			continue
		}
		_, err = s.Store.DB.ExecContext(work, "UPDATE document_corpus_jobs SET status='running' WHERE document_id=? AND status='queued'", documentID)
		var corpus *documentCorpus
		if err == nil {
			child, cancel := context.WithTimeout(work, 3*time.Minute)
			corpus, err = s.documentCorpus(child, documentID, nil)
			cancel()
		}
		if err == nil {
			_, _ = s.Store.DB.Exec(`DELETE FROM document_corpus_jobs WHERE document_id=? AND status='running'
 AND EXISTS(SELECT 1 FROM document_corpora WHERE document_id=? AND revision=? AND fingerprint=?)`, documentID, documentID, corpus.Revision, corpus.Fingerprint)
		} else {
			status := "failed"
			if work.Err() != nil || errors.Is(err, errCorpusBusy) {
				status = "queued"
			}
			_, _ = s.Store.DB.Exec("UPDATE document_corpus_jobs SET status=? WHERE document_id=? AND status='running'", status, documentID)
			if status == "failed" {
				s.diagnosticEvent(slog.LevelWarn, "corpus.prepare.failed", "documentId", documentID, "errorCode", fault.KindOf(err))
			}
		}
		finish()
	}
}
func addCorpusPassage(c *documentCorpus, section, label, text string, location any, precision string) {
	text = strings.TrimSpace(text)
	if text == "" {
		return
	}
	raw, _ := json.Marshal(location)
	// Bounded slices preserve reachability for long paragraphs.
	for text != "" {
		n := min(len(text), 2400)
		for n > 0 && !utf8.ValidString(text[:n]) {
			n--
		}
		for n > 1 {
			encoded, _ := json.Marshal(text[:n])
			if len(encoded) <= 4000 {
				break
			}
			n /= 2
			for n > 0 && !utf8.ValidString(text[:n]) {
				n--
			}
		}
		piece := text[:n]
		c.Passages = append(c.Passages, documentPassage{Section: section, Label: label, Text: piece, Location: raw, Precision: precision})
		text = text[n:]
	}
}

type extractedPDF struct {
	TotalPages int `json:"totalPages"`
	Pages      []struct {
		Page  int `json:"page"`
		Spans []struct {
			Text   string                                `json:"text"`
			Bounds struct{ X, Y, Width, Height float64 } `json:"bounds"`
		} `json:"spans"`
	} `json:"pages"`
	Outline []struct {
		Title string `json:"title"`
		Page  int    `json:"page"`
	} `json:"outline"`
}

func (s *processingService) pdfCorpus(ctx context.Context, d Document, c *documentCorpus, layout *layoutManifest) error {
	var extracted extractedPDF
	if layout != nil && layout.Pages > 1000 {
		return fault.New(fault.ErrorProtocol, "已有解析的页数超过支持范围")
	}
	missingPages := []string{}
	if layout != nil {
		for page := 1; page <= layout.Pages; page++ {
			if !parsedPage(layout, page) {
				missingPages = append(missingPages, fmt.Sprint(page))
			}
		}
	}
	needsExtraction := layout == nil || len(missingPages) > 0
	worker := corpusProcessor()
	node := os.Getenv("NEOREAD_NODE")
	if needsExtraction && worker != "" && node != "" {
		work, err := os.MkdirTemp(filepath.Join(s.Store.Root, "ai-work"), "corpus-")
		if err != nil {
			return err
		}
		defer os.RemoveAll(work)
		out := filepath.Join(work, "text.json")
		cmd := runtimeenv.CommandContext(ctx, node, worker, "--input", s.Store.File(d), "--output", out)
		if layout != nil {
			cmd.Args = append(cmd.Args, "--pages", strings.Join(missingPages, ","))
		}
		cmd.Dir = work
		cmd.Env = append(os.Environ(), "ELECTRON_RUN_AS_NODE=1")
		cmd.Stderr = io.Discard
		cmd.WaitDelay = 3_000_000_000
		if err = cmd.Run(); err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return fault.New(fault.ErrorConfiguration, "全文文字提取失败，请检查 PDF 或本地解析程序")
		}
		info, err := os.Stat(out)
		if err != nil || info.Size() > 32<<20 {
			return fault.New(fault.ErrorLimit, "PDF 原文索引不可用或过大")
		}
		data, err := os.ReadFile(out)
		if err != nil {
			return err
		}
		if json.Unmarshal(data, &extracted) != nil || len(extracted.Pages) < 1 || extracted.TotalPages < 1 || extracted.TotalPages > 1000 {
			return fmt.Errorf("PDF corpus invalid")
		}
	}
	if len(extracted.Pages) == 0 && layout == nil {
		return fault.New(fault.ErrorConfiguration, "全文检索需要本地 PDF 文字提取程序，请重新构建 NeoRead")
	}
	if layout != nil {
		c.Coverage.TotalUnits = layout.Pages
		if extracted.TotalPages > 0 && extracted.TotalPages != layout.Pages {
			return fault.New(fault.ErrorProtocol, "已有解析与 PDF 页数不符，请重新解析")
		}
	} else {
		c.Coverage.TotalUnits = extracted.TotalPages
	}
	if needsExtraction && len(extracted.Pages) == 0 {
		c.Coverage.Warnings = append(c.Coverage.Warnings, "当前仅可读取已解析页面，全文文字提取程序尚未就绪")
	}
	extractedPages := map[int]int{}
	complexText := false
	for i, page := range extracted.Pages {
		if page.Page < 1 || page.Page > c.Coverage.TotalUnits {
			return fmt.Errorf("PDF page invalid")
		}
		if _, duplicate := extractedPages[page.Page]; duplicate {
			return fmt.Errorf("PDF page duplicated")
		}
		extractedPages[page.Page] = i
	}
	for number := 1; number <= c.Coverage.TotalUnits; number++ {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		section := fmt.Sprintf("p%d", number)
		label := fmt.Sprintf("第 %d 页", number)
		for _, o := range extracted.Outline {
			if o.Page <= number && o.Title != "" {
				label = o.Title
			}
		}
		start := len(c.Passages)
		// Already parsed pages use existing blocks and their exact geometry.
		if layout != nil && parsedPage(layout, number) {
			for _, b := range layout.Blocks {
				if b.Page == number && !isPDFPageDecoration(b) && strings.TrimSpace(b.Text) != "" {
					if isImageAsset(b) && b.Image != "" {
						complexText = true
					}
					addCorpusPassage(c, section, label, b.prose(), map[string]any{"type": "pdf", "page": number, "rects": []any{b.Bounds}}, "block")
				}
			}
		}
		if extractedIndex, available := extractedPages[number]; available && (layout == nil || !parsedPage(layout, number)) {
			page := extracted.Pages[extractedIndex]
			var text strings.Builder
			flush := func() {
				addCorpusPassage(c, section, label, text.String(), map[string]any{"type": "pdf", "page": number}, "page")
				text.Reset()
			}
			for _, span := range page.Spans {
				if text.Len() > 1800 {
					flush()
				}
				text.WriteString(span.Text)
				text.WriteByte(' ')
			}
			flush()
		}
		if len(c.Passages) > start {
			c.Coverage.SearchableUnits++
		} else {
			c.Coverage.Missing = append(c.Coverage.Missing, section)
		}
	}
	if len(c.Coverage.Missing) > 0 {
		c.Coverage.Status = "partial"
		c.Coverage.Warnings = append(c.Coverage.Warnings, "部分页面没有可检索文字，可查看对应页面原图")
	}
	if complexText {
		c.Coverage.Warnings = append(c.Coverage.Warnings, "表格、图表和公式只索引已有原文文字；二维结构需对照原文")
	}
	return nil
}
