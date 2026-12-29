package neoread

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"strings"
)

// Run inside the replacement transaction. A filtered layout cannot prove
// that a renumbered block is unique, so it may refresh only exact keys.
func reconcileRetranslatedAnnotations(tx *sql.Tx, document string, current TranslationBlock, m layoutManifest) (int, error) {
	ctx, cancel := context.WithTimeout(context.Background(), annotationRecoveryTimeout)
	defer cancel()
	changed, _, err := recoverAnnotationRows(ctx, tx, document, m, []TranslationBlock{current}, true)
	return changed, err
}

func recoverAnnotationRows(ctx context.Context, tx *sql.Tx, document string, m layoutManifest, items []TranslationBlock, scoped bool) (int, bool, error) {
	translations := make(map[translationKey]TranslationBlock, len(items))
	for _, item := range items {
		translations[item.key()] = item
	}
	query := `SELECT id,json_extract(body,'$.location') FROM annotations
 WHERE document_id=? AND json_type(body,'$.location.translation')='object'`
	args := []any{document}
	if scoped {
		item := items[0]
		query += ` AND EXISTS(SELECT 1 FROM json_each(body,'$.location.translation.ranges') r
   WHERE json_extract(r.value,'$.blockId')=? OR json_extract(r.value,'$.sourceHash')=?`
		args = append(args, item.BlockID, item.SourceHash)
		if m.Run != "" && !m.partialBlocks {
			query += " OR json_extract(r.value,'$.blockId') LIKE ?"
			args = append(args, strings.SplitN(item.BlockID, "-", 2)[0]+"-%")
		}
		query += ")"
	}
	rows, err := tx.QueryContext(ctx, query+" ORDER BY id", args...)
	if err != nil {
		return 0, false, err
	}
	defer rows.Close()
	type patch struct {
		id       string
		location json.RawMessage
	}
	var changes []patch
	layout := indexLayout(m)
	checked := true
	for rows.Next() {
		var id, location string
		if err = rows.Scan(&id, &location); err != nil {
			return 0, false, err
		}
		raw := json.RawMessage(location)
		updated, ready := recoverTranslationLocation(raw, layout, translations, scoped)
		checked = checked && ready
		if !bytes.Equal(raw, updated) {
			changes = append(changes, patch{id, updated})
		}
	}
	if err = rows.Err(); err != nil {
		return 0, false, err
	}
	for _, change := range changes {
		if _, err = tx.ExecContext(ctx, "UPDATE annotations SET body=json_set(body,'$.location',json(?)) WHERE id=? AND document_id=?", string(change.location), change.id, document); err != nil {
			return 0, false, err
		}
	}
	return len(changes), checked, ctx.Err()
}
