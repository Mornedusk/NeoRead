package neoread

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"strings"

	"neoread.local/server/internal/fault"
)

type TranslationSentence struct {
	// Source is the model's sentence, which may repair extraction errors.
	Source string `json:"source"`
	Target string `json:"target"`
	// Anchor is the extracted text the sentence covers, set when it differs
	// from Source. Readers locate sentences in the PDF text layer by it.
	Anchor string `json:"anchor,omitempty"`
}
type TranslationBlock struct {
	OCRText         string                `json:"ocrText,omitempty"`
	OCRStatus       string                `json:"ocrStatus,omitempty"`
	BlockID         string                `json:"blockId"`
	SourceHash      string                `json:"sourceHash"`
	Status          string                `json:"status"`
	Sentences       []TranslationSentence `json:"sentences"`
	FormulaMarkdown string                `json:"formulaMarkdown,omitempty"`
	// TableMarkdown is a table conversion row's result.
	TableMarkdown string `json:"tableMarkdown,omitempty"`
	// Table is the reader's view of the block's conversion, never stored.
	Table *TableConversion `json:"table,omitempty"`
	// Conversion marks a row as image work; text rows leave it empty.
	Conversion string `json:"conversion,omitempty"`
	// Priority above zero marks an explicit conversion request.
	Priority int    `json:"priority,omitempty"`
	Error    string `json:"error,omitempty"`
}

func translationSource(b PDFBlock) string {
	if isPDFPageDecoration(b) {
		return ""
	}
	switch b.Label {
	case "reference", "reference_content", "display_formula", "inline_formula", "formula_number", "header", "footer", "number":
		return ""
	}
	if isImageAsset(b) {
		return strings.TrimSpace(b.Caption)
	}
	return strings.TrimSpace(b.Text)
}
func translationHash(source string) string {
	sum := sha256.Sum256([]byte("zh-CN:v1:" + source))
	return hex.EncodeToString(sum[:])
}
func needsTranslation(b PDFBlock) bool { return translationSource(b) != "" }

// newTranslation is a block's primary row: its prose or caption, or the
// conversion row when the block has no text of its own.
func newTranslation(b PDFBlock) TranslationBlock {
	if source := translationSource(b); source != "" {
		return TranslationBlock{BlockID: b.ID, SourceHash: translationHash(source), Status: "pending", Sentences: []TranslationSentence{}}
	}
	if item, ok := conversionItem(b); ok {
		return item
	}
	return TranslationBlock{BlockID: b.ID, SourceHash: translationHash(""), Status: "pending", Sentences: []TranslationSentence{}}
}

func (s *translationService) retryFailedTranslations(documentID string) error {
	m, err := s.readLayout(documentID)
	if err != nil {
		return nil
	}
	items, err := s.translations(documentID, m)
	if err != nil {
		return err
	}
	for _, t := range items {
		if t.Conversion == "" && t.Status == "failed" {
			t.Status = "pending"
			t.Error = ""
			if err = s.saveTranslation(documentID, t); err != nil {
				return err
			}
		}
	}
	return nil
}

func (s *translationService) saveTranslation(documentID string, t TranslationBlock, source ...translationInput) error {
	save := func() error {
		s.feed.mu.Lock()
		defer s.feed.mu.Unlock()
		return s.writeTranslation(documentID, t, source...)
	}
	if t.Status == "complete" {
		return s.annotation.withReconciliation(save)
	}
	return save()
}

// writeTranslation saves one record. Callers hold feed.mu, and
// annotationMu when the record is complete.
func (s *translationService) writeTranslation(documentID string, t TranslationBlock, source ...translationInput) error {
	t.Table = nil
	body, err := json.Marshal(t)
	if err != nil {
		return err
	}
	tx, err := s.Store.DB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	changed := 0
	if t.Status == "complete" {
		changed, err = reconcileRetranslatedAnnotations(tx, documentID, t, source...)
		if err != nil {
			return err
		}
	}
	if _, err = tx.Exec(`INSERT INTO translations(document_id,block_id,source_hash,status,body) VALUES(?,?,?,?,?) ON CONFLICT(document_id,block_id,source_hash) DO UPDATE SET status=excluded.status,body=excluded.body`, documentID, t.BlockID, t.SourceHash, t.Status, string(body)); err != nil {
		return err
	}
	if _, err = tx.Exec("INSERT INTO annotation_recovery(document_id,checked) VALUES(?,0) ON CONFLICT(document_id) DO UPDATE SET checked=0", documentID); err != nil {
		return err
	}
	if t.Status == "complete" {
		if _, err = tx.Exec("DELETE FROM translation_previous WHERE document_id=? AND block_id=? AND source_hash=?", documentID, t.BlockID, t.SourceHash); err != nil {
			return err
		}
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	if changed > 0 {
		s.annotation.publishAnnotationChange(documentID)
		s.diagnosticEvent(slog.LevelInfo, "annotation.retranslation.reconcile", "documentId", documentID, "count", changed)
	}
	s.publishChanges(documentID, []TranslationBlock{t})
	return nil
}
func (s *translationService) documentTranslations(w http.ResponseWriter, r *http.Request) {
	d, err := s.Store.Document(r.PathValue("id"))
	if err != nil || d.Type != "pdf" {
		fail(w, 404, "文档不存在")
		return
	}
	m, err := s.readLayout(d.ID)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			fail(w, 500, "无法读取版面索引")
			return
		}
		respond(w, 200, []TranslationBlock{})
		return
	}
	items, err := s.visibleTranslations(d.ID, m)
	if err != nil {
		fail(w, 500, "无法读取译文")
		return
	}
	respond(w, 200, items)
}

// Requests only enqueue work. The translation lane owns provider calls and persists
// completed responses independently, so closing a reader never loses progress.
func (s *translationService) requestTranslation(w http.ResponseWriter, r *http.Request) {
	d, err := s.Store.Document(r.PathValue("id"))
	if err != nil || d.Type != "pdf" {
		fail(w, 404, "文档不存在")
		return
	}
	var req struct {
		BlockID string `json:"blockId"`
		Force   bool   `json:"force"`
	}
	if !decode(w, r, &req) {
		return
	}
	if req.Force && strings.TrimSpace(req.BlockID) == "" {
		fail(w, 400, "重新翻译需要指定段落")
		return
	}
	s.queue.control.Lock()
	defer s.queue.control.Unlock()
	if req.BlockID == "" && d.ByChapter {
		fail(w, 400, "图书请按章节翻译")
		return
	}
	m, err := s.readLayout(d.ID)
	if err != nil {
		fail(w, 409, "正文仍在解析中")
		return
	}
	s.queue.mu.Lock()
	defer s.queue.mu.Unlock()
	p, err := s.Store.processing(d.ID)
	if err != nil || (!req.Force && !p.Enabled) {
		fail(w, 409, "请先开始翻译")
		return
	}
	if req.Force {
		if p.Retranslating || s.queue.blocked[d.ID] || p.Phase == "learning" {
			fail(w, 409, "正文仍在解析中")
			return
		}
		if p.TranslationScopeKind == "chapter" && len(p.TranslationBlocks) > 0 {
			fail(w, 409, "请先暂停或完成当前章节翻译，再重新翻译单个段落")
			return
		}
		selected := selectTranslationBlocks(m, []string{req.BlockID})
		items, readErr := s.textTranslations(d.ID, selected)
		if readErr != nil {
			fail(w, 500, "无法读取译文")
			return
		}
		if len(items) == 0 {
			fail(w, 404, "没有可翻译的段落")
			return
		}
		if err = s.queueTranslationBlock(p, items[0]); err != nil {
			s.diagnosticEvent(slog.LevelError, "translation.block_queue_failed", "documentId", d.ID, "blockId", req.BlockID, "errorCode", fault.ErrorSave)
			fail(w, 500, "无法保存翻译任务")
			return
		}
		s.diagnosticEvent(slog.LevelInfo, "translation.block_queued", "documentId", d.ID, "blockId", req.BlockID)
		respond(w, 202, map[string]bool{"queued": true})
		return
	}
	items, err := s.textTranslations(d.ID, m)
	if err != nil {
		fail(w, 500, "无法读取译文")
		return
	}
	found := req.BlockID == ""
	for _, t := range items {
		if req.BlockID != "" && t.BlockID != req.BlockID {
			continue
		}
		found = true
		if t.Status == "complete" || t.Status == "running" {
			continue
		}
		t.Status = "pending"
		t.Error = ""
		if err = s.saveTranslation(d.ID, t); err != nil {
			fail(w, 500, "无法保存翻译任务")
			return
		}
	}
	if !found {
		fail(w, 404, "没有可翻译的段落")
		return
	}
	if p.Status != "running" || (p.Translating != nil && p.Translating.Status != "running") {
		if p.Phase == "ready" {
			p.Phase = "translating"
		}
		p.Status = "queued"
		p.Detail = "等待继续处理"
		p.queueTranslation = true
		if err = s.Store.saveProcessing(p); err != nil {
			fail(w, 500, "无法安排翻译任务")
			return
		}
	}
	respond(w, 202, map[string]bool{"queued": true})
}

func parseTranslation(raw, source string) ([]TranslationSentence, error) {
	raw = strings.TrimSpace(raw)
	if strings.HasPrefix(raw, "```") {
		if i := strings.IndexByte(raw, '\n'); i >= 0 {
			raw = strings.TrimSpace(raw[i+1:])
			raw = strings.TrimSpace(strings.TrimSuffix(raw, "```"))
		}
	}
	var out struct {
		Sentences []TranslationSentence `json:"sentences"`
	}
	if json.Unmarshal([]byte(raw), &out) != nil || len(out.Sentences) == 0 {
		return nil, errors.New("译文格式不完整，请重试此段")
	}
	var joined strings.Builder
	for i, sentence := range out.Sentences {
		out.Sentences[i].Anchor = ""
		if strings.TrimSpace(sentence.Source) == "" || strings.TrimSpace(sentence.Target) == "" {
			return nil, errors.New("译文存在空句，请重试此段")
		}
		joined.WriteString(sentence.Source)
		joined.WriteByte(' ')
	}
	normalize := func(v string) string { return strings.Join(strings.Fields(v), "") }
	if normalize(joined.String()) == normalize(source) {
		return out.Sentences, nil
	}
	if !similarText(joined.String(), source) {
		return nil, errors.New("原文句子未完整对应，请重试此段")
	}
	for i, anchor := range alignAnchors(source, out.Sentences) {
		out.Sentences[i].Anchor = anchor
	}
	return out.Sentences, nil
}
