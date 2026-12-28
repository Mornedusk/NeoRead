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

// Retry makes failed rows runnable together with their processing stage.
func (s *translationService) resumeTranslation(p Processing, op processingUpdate) error {
	s.feed.mu.Lock()
	defer s.feed.mu.Unlock()
	s.Store.processingWriteMu.Lock()
	defer s.Store.processingWriteMu.Unlock()
	if op != replaceProcessing {
		current, err := s.Store.processing(p.DocumentID)
		if err != nil {
			return err
		}
		p = mergeProcessing(current, p, op)
	}
	plan := translationPlan{state: p}
	m, err := s.readLayout(p.DocumentID)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err == nil {
		if len(p.TranslationBlocks) > 0 {
			m = selectTranslationBlocks(m, p.TranslationBlocks)
		}
		items, err := s.textTranslations(p.DocumentID, m)
		if err != nil {
			return err
		}
		for _, item := range items {
			if item.Status == "failed" {
				plan.pending = append(plan.pending, TranslationBlock{BlockID: item.BlockID, SourceHash: item.SourceHash, Status: "pending", Sentences: []TranslationSentence{}})
			}
		}
	}
	return s.commitTranslationPlan(plan)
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
	if err = writeTextRow(tx, documentID, t); err != nil {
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
	d, err := s.Store.ActiveDocument(r.PathValue("id"))
	if err != nil {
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
