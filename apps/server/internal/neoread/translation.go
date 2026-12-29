package neoread

import (
	"crypto/sha256"
	"encoding/hex"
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

func translatableBlock(b PDFBlock) bool {
	if isPDFPageDecoration(b) {
		return false
	}
	switch b.Label {
	case "reference", "reference_content", "display_formula", "inline_formula", "formula_number":
		return false
	}
	return true
}
func translationSource(b PDFBlock) string {
	if !translatableBlock(b) {
		return ""
	}
	if isImageAsset(b) {
		return strings.TrimSpace(b.Caption)
	}
	if b.ocrDependency != "" {
		return ""
	}
	return b.translationProse()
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
	defer s.Store.processingLocks.lock(p.DocumentID)()
	current, err := s.Store.processing(p.DocumentID)
	if err != nil {
		return err
	}
	p = mergeProcessing(current, p, op)
	if op == controlProgress {
		p.setPaused(stageTranslation, false)
	}
	return s.resumeTranslationLocked(p, op)
}

func (s *translationService) resumeTranslationLocked(p Processing, op processingUpdate) error {
	plan := translationPlan{state: p}
	if p.Reparsing {
		// A retry must not admit work from the superseded manifest.
		return s.commitTranslationPlan(plan)
	}
	m, err := s.readTranslationBlocks(p.DocumentID, p.TranslationBlocks)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err == nil {
		items, err := s.textTranslations(p.DocumentID, m)
		if err != nil {
			return err
		}
		runnable := false
		for _, item := range items {
			runnable = runnable || item.Status == "pending" || item.Status == "running" || item.Status == "failed"
			if item.Status == "failed" {
				plan.pending = append(plan.pending, TranslationBlock{BlockID: item.BlockID, SourceHash: item.SourceHash, Status: "pending", Sentences: []TranslationSentence{}})
			}
		}
		if op == retryFailed && p.Phase == "translating" {
			d, err := s.Store.ActiveDocument(p.DocumentID)
			if err != nil {
				return err
			}
			if !d.ByChapter || len(p.TranslationBlocks) > 0 || p.Retranslating {
				plan.reserveOCR(&plan.state, m, p.Retranslating)
				if len(plan.ocrKeys) > 0 && !runnable && !p.Retranslating {
					plan.state.awaitOCR()
				}
			}
		}
	}
	return s.commitTranslationPlan(plan)
}

func (s *translationService) saveTranslation(documentID string, t TranslationBlock, source ...translationInput) error {
	// Anchor reconciliation shares the document mutation order with undo and recovery.
	if t.Status == "complete" {
		defer s.annotation.annotationWrites.lock(documentID)()
	}
	defer s.Store.processingLocks.lock(documentID)()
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
