package neoread

import (
	"database/sql"
	"log/slog"
)

// Project the exact rows that would remain after withdrawing a paragraph
// scope. The resulting view is also the input to chapter eligibility checks.
func (rows translationRows) retract(input layoutManifest) []TranslationBlock {
	var changes []TranslationBlock
	for _, item := range input.textItems() {
		key := item.key()
		current, ok := rows.current[key]
		if !ok || current.Status == "complete" {
			continue
		}
		if previous, ok := rows.previous[key]; ok {
			item = previous
		} else {
			item.Status = "idle"
		}
		rows.current[key] = item
		changes = append(changes, item)
	}
	return changes
}

func writeTextRow(tx *sql.Tx, id string, item TranslationBlock) error {
	item.Table = nil
	item.OCRText, item.OCRStatus = "", ""
	_, err := tx.Exec(`INSERT INTO translations(document_id,block_id,source_hash,status,body) VALUES(?,?,?,?,?)
 ON CONFLICT(document_id,block_id,source_hash) DO UPDATE SET status=excluded.status,body=excluded.body`, id, item.BlockID, item.SourceHash, item.Status, jsonText(item))
	return err
}

func (plan *translationPlan) write(tx *sql.Tx, m layoutManifest) error {
	id := plan.state.DocumentID
	var active bool
	if err := tx.QueryRow("SELECT EXISTS(SELECT 1 FROM documents WHERE id=? AND type='pdf' AND deleted_at='')", id).Scan(&active); err != nil {
		return err
	}
	if !active {
		return translationRejection{404, "文档不存在"}
	}
	for _, row := range plan.retryOCR {
		result, err := tx.Exec("UPDATE translations SET status='pending',body=?,priority=0 WHERE document_id=? AND block_id=? AND source_hash=? AND status='failed'", jsonText(row), id, row.BlockID, row.SourceHash)
		if err != nil {
			return err
		}
		if n, err := result.RowsAffected(); err != nil {
			return err
		} else if n != 1 {
			return errStaleConversion
		}
	}
	if plan.repairConversions {
		queued, err := repairPublishedConversions(tx, &plan.state, m)
		if err != nil {
			return err
		}
		plan.conversions = append(queued, plan.retryOCR...)
		counts, err := readConversionCounts(tx, id, m)
		if err != nil {
			return err
		}
		if err := counts.project(tx, &plan.state); err != nil {
			return err
		}
	}
	if err := plan.writeRows(tx, id); err != nil {
		return err
	}
	if err := markOCRDependencies(tx, id, plan.ocrKeys, plan.preempt); err != nil {
		return err
	}
	return writeProcessing(tx, plan.state)
}

func (plan translationPlan) writeRows(tx *sql.Tx, id string) error {
	for _, item := range plan.restore {
		if err := writeTextRow(tx, id, item); err != nil {
			return err
		}
		if _, err := tx.Exec("DELETE FROM translation_previous WHERE document_id=? AND block_id=? AND source_hash=?", id, item.BlockID, item.SourceHash); err != nil {
			return err
		}
	}
	if len(plan.previous) > 0 || plan.restart != nil {
		if err := captureAnnotationAnchors(tx, id, plan.previous); err != nil {
			return err
		}
		if plan.restart != nil {
			if _, err := tx.Exec("INSERT INTO translation_restarts(document_id,options) VALUES(?,?) ON CONFLICT(document_id) DO UPDATE SET options=excluded.options", id, jsonText(plan.restart)); err != nil {
				return err
			}
			if _, err := tx.Exec(`INSERT INTO translation_previous(document_id,block_id,source_hash,body)
 SELECT document_id,block_id,source_hash,body FROM translations WHERE document_id=? AND status='complete'
 ON CONFLICT(document_id,block_id,source_hash) DO UPDATE SET body=excluded.body`, id); err != nil {
				return err
			}
		} else {
			for _, item := range plan.previous {
				if _, err := tx.Exec(`INSERT INTO translation_previous(document_id,block_id,source_hash,body) VALUES(?,?,?,?)
 ON CONFLICT(document_id,block_id,source_hash) DO UPDATE SET body=excluded.body`, id, item.BlockID, item.SourceHash, jsonText(item)); err != nil {
					return err
				}
			}
		}
	}
	for _, item := range plan.pending {
		if err := writeTextRow(tx, id, item); err != nil {
			return err
		}
	}
	if len(plan.pending) > 0 || plan.restart != nil {
		if _, err := tx.Exec("INSERT INTO annotation_recovery(document_id,checked) VALUES(?,0) ON CONFLICT(document_id) DO UPDATE SET checked=0", id); err != nil {
			return err
		}
	}
	return nil
}

// Caller holds the document lock until every committed change
// has been published. A failure at any row leaves the old scope intact.
func (s *translationService) commitTranslationPlan(plan translationPlan) error {
	var m layoutManifest
	if plan.repairConversions {
		var err error
		m, err = s.cachedLayout(plan.state.DocumentID)
		if err != nil {
			return err
		}
	}
	tx, err := s.Store.DB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err = plan.write(tx, m); err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	s.Store.recordProcessing(plan.state, &plan)
	if len(plan.retryOCR) > 0 {
		s.diagnosticEvent(slog.LevelInfo, "translation.ocr_requeued", "documentId", plan.state.DocumentID, "count", len(plan.retryOCR))
	}
	s.publishChanges(plan.state.DocumentID, append(append(plan.restore, plan.pending...), plan.conversions...))
	return nil
}

// The flag belongs to the exact crop row. Its partial index is both the
// dispatch queue and the outstanding set, including already running crops.
func markOCRDependencies(tx *sql.Tx, doc string, keys []translationKey, reset bool) error {
	if reset {
		if _, err := tx.Exec("UPDATE translations SET ocr_required=NULL WHERE document_id=? AND ocr_required=1 AND status IN ('pending','running')", doc); err != nil {
			return err
		}
	}
	for _, key := range keys {
		if _, err := tx.Exec("UPDATE translations SET ocr_required=1 WHERE document_id=? AND block_id=? AND source_hash=? AND status IN ('pending','running')", doc, key.block, key.hash); err != nil {
			return err
		}
	}
	return nil
}
