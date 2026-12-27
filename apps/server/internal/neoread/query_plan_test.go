package neoread

import (
	"strings"
	"testing"
)

func TestIndexedLibraryQueries(t *testing.T) {
	db := testServer(t).Store.DB
	for _, tc := range []struct {
		index, query string
		args         []any
	}{
		{"annotations_document", "SELECT body FROM annotations WHERE document_id=? ORDER BY rowid", []any{"doc"}},
		{"documents_recent", listDocumentsSQL, nil},
		{"translations_document_status", "SELECT body FROM translations WHERE document_id=? AND status='pending'", []any{"doc"}},
		{"translations_queue", conversionCandidates + conversionOrder, []any{conversionFormula, conversionTable, conversionOCR}},
		{"processing_queue", "SELECT body FROM document_processing WHERE phase=? AND status='queued' ORDER BY rowid LIMIT 1", []any{"learning"}},
		{"processing_usage_document", "SELECT body FROM processing_usage WHERE document_id=?", []any{"doc"}},
		{"processing_intervals_document", "SELECT stage FROM processing_intervals WHERE document_id=?", []any{"doc"}},
		{"chat_agent_runs_document", "SELECT body FROM chat_agent_runs WHERE document_id=?", []any{"doc"}},
	} {
		t.Run(tc.index, func(t *testing.T) {
			rows, err := db.Query("EXPLAIN QUERY PLAN "+tc.query, tc.args...)
			if err != nil {
				t.Fatal(err)
			}
			defer rows.Close()
			found := false
			for rows.Next() {
				var id, parent, unused int
				var detail string
				if err := rows.Scan(&id, &parent, &unused, &detail); err != nil {
					t.Fatal(err)
				}
				t.Log(detail)
				if strings.HasPrefix(detail, "SCAN ") || strings.Contains(detail, "TEMP B-TREE") {
					t.Error(detail)
				}
				if strings.HasPrefix(detail, "SEARCH ") && strings.Contains(detail, tc.index+" ") {
					found = true
				}
			}
			if err := rows.Err(); err != nil {
				t.Fatal(err)
			}
			if !found {
				t.Fatal("missing indexed lookup", tc.index)
			}
		})
	}
}
