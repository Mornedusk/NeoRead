package neoread

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"path/filepath"
	"strings"
	"time"
)

const blockMigrationKey = "migration:block-target:v1"

type blockCursor struct {
	Last string `json:"last"`
	Done bool   `json:"done"`
}

func (c blockCursor) save(tx *sql.Tx) error {
	_, err := tx.Exec("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", blockMigrationKey, jsonText(c))
	return err
}

// The cursor advances in the document's transaction. Do not hold any rows
// across writes on the single startup connection.
func (s *Store) migrateBlockTranslations(progress func(int)) (err error) {
	var c blockCursor
	var raw string
	err = s.DB.QueryRow("SELECT value FROM settings WHERE key=?", blockMigrationKey).Scan(&raw)
	if err == nil {
		if err = json.Unmarshal([]byte(raw), &c); err != nil || c.Done {
			return err
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	var processed, documents int
	defer func() {
		if err != nil {
			slog.Error("library.block_migration_failed", "completedDocuments", documents)
		} else if documents > 0 {
			slog.Info("library.block_migration_completed", "completedDocuments", documents, "processedRows", processed)
		}
	}()
	var lastPulse time.Time
	advance := func() {
		processed++
		if progress != nil && time.Since(lastPulse) >= time.Second {
			lastPulse = time.Now()
			progress(processed)
		}
	}
	for {
		rows, e := s.DB.Query("SELECT id FROM documents WHERE id>? ORDER BY id LIMIT 32", c.Last)
		if e != nil {
			return e
		}
		var ids []string
		for rows.Next() {
			var doc string
			if e = rows.Scan(&doc); e != nil {
				rows.Close()
				return e
			}
			ids = append(ids, doc)
		}
		if e = rows.Err(); e != nil {
			return e
		}
		if len(ids) == 0 {
			break
		}
		for _, doc := range ids {
			if err = s.convertBlockDocument(doc, advance); err != nil {
				return fmt.Errorf("block migration: %w", err)
			}
			c.Last = doc
			documents++
			advance()
		}
	}
	tx, err := s.DB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.Exec(`UPDATE settings SET value=json_remove(value,'$.linkTranslationAnnotations')
 WHERE key='neoread' AND json_type(value,'$.linkTranslationAnnotations') IS NOT NULL`); err != nil {
		return err
	}
	c.Done = true
	if err = c.save(tx); err != nil {
		return err
	}
	return tx.Commit()
}

type blockMigration struct {
	tx      *sql.Tx
	doc     string
	blocks  map[string]PDFBlock
	example map[translationKey]TranslationBlock
	digests map[string]string
	advance func()
}

func (s *Store) convertBlockDocument(doc string, advance func()) error {
	tx, err := s.DB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	m := blockMigration{tx: tx, doc: doc, blocks: map[string]PDFBlock{}, advance: advance}
	if s.Root != ":memory:" && filepath.IsLocal(doc) && filepath.Base(doc) == doc && doc != "." {
		layout, e := readValidatedLayout(filepath.Join(s.Root, "cache", doc, "analysis", "manifest.json"))
		if e == nil {
			if err = applyOCRRows(tx, doc, layout.Blocks); err != nil {
				return err
			}
			for _, b := range layout.Blocks {
				m.blocks[b.ID] = b
			}
		}
	}
	if err = m.loadExample(); err != nil {
		return err
	}
	// Linked copies and exact old windows need both old versions intact.
	if err = m.annotations(); err != nil {
		return err
	}
	for _, table := range []string{"translations", "translation_previous"} {
		if err = m.convertRows(table); err != nil {
			return err
		}
	}
	if err = m.navigation(); err != nil {
		return err
	}
	if err = (blockCursor{Last: doc}).save(tx); err != nil {
		return err
	}
	return tx.Commit()
}

func (m *blockMigration) loadExample() error {
	var eligible bool
	err := m.tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM documents d JOIN settings g ON g.key='library:example'
 WHERE d.id=? AND d.deleted_at='' AND g.value=d.id)`, m.doc).Scan(&eligible)
	if err != nil || !eligible {
		return err
	}
	data, err := examplePaper.ReadFile("example-paper/paper.json")
	if err != nil {
		return err
	}
	var paper bundledPaper
	if err = json.Unmarshal(data, &paper); err != nil || paper.ID != m.doc {
		return err
	}
	m.example = map[translationKey]TranslationBlock{}
	m.digests = paper.PreviousTranslations
	for _, t := range paper.Translations {
		m.example[t.key()] = t
	}
	return nil
}

type oldText struct {
	TranslationBlock
	Sentences []struct {
		Source, Anchor string
		Target         *string
	} `json:"sentences"`
}

type oldRow struct{ block, hash, status, body string }

func (m *blockMigration) convertRows(table string) error {
	status := "status"
	if table == "translation_previous" {
		status = "''"
	}
	var last oldRow
	for {
		rows, err := m.tx.Query("SELECT block_id,source_hash,"+status+",body FROM "+table+
			" WHERE document_id=? AND (block_id,source_hash)>(?,?) ORDER BY block_id,source_hash LIMIT 128", m.doc, last.block, last.hash)
		if err != nil {
			return err
		}
		var batch []oldRow
		for rows.Next() {
			var row oldRow
			if err = rows.Scan(&row.block, &row.hash, &row.status, &row.body); err != nil {
				rows.Close()
				return err
			}
			batch = append(batch, row)
		}
		if err = rows.Err(); err != nil {
			return err
		}
		if len(batch) == 0 {
			return nil
		}
		for _, row := range batch {
			body, err := m.convertRow(row, table == "translations")
			if err != nil {
				return err
			}
			if body != row.body {
				if err = updateMigrated(m.tx, "UPDATE "+table+" SET body=? WHERE document_id=? AND block_id=? AND source_hash=?", body, m.doc, row.block, row.hash); err != nil {
					return err
				}
			}
			m.advance()
			last = row
		}
	}
}

func updateMigrated(tx *sql.Tx, query string, args ...any) error {
	result, err := tx.Exec(query, args...)
	if err != nil {
		return err
	}
	count, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if count != 1 {
		return errors.New("unexpected migration update count")
	}
	return nil
}

func (m *blockMigration) convertRow(row oldRow, current bool) (string, error) {
	var old oldText
	var fields map[string]json.RawMessage
	if json.Unmarshal([]byte(row.body), &old) != nil || json.Unmarshal([]byte(row.body), &fields) != nil ||
		row.block == "" || row.hash == "" || old.BlockID != row.block || old.SourceHash != row.hash || old.Status == "" || current && old.Status != row.status || string(fields["target"]) == "null" {
		return "", errors.New("invalid translation record")
	}
	if err := m.joinTarget(&old); err != nil {
		return "", err
	}
	if old.Status == "complete" && old.Conversion == "" && old.FormulaMarkdown == "" && old.TableMarkdown == "" && old.OCRText == "" && strings.TrimSpace(old.Target) == "" {
		return "", errors.New("missing completed translation")
	}
	if fields["sentences"] == nil && fields["target"] != nil {
		return row.body, nil
	}
	if item, ok := m.example[old.key()]; ok && current && old.Status == "complete" && item.readable() {
		// Preserve the verified mathematical typesetting of an already repaired
		// sample only when both the original display text and translation agree.
		if item.SourceMarkdown != "" && item.Target == old.Target {
			var sources []string
			for _, part := range old.Sentences {
				sources = append(sources, part.Source)
			}
			if strings.Join(sources, " ") == item.SourceMarkdown && fields["sourceMarkdown"] == nil {
				fields["sourceMarkdown"] = json.RawMessage(jsonText(item.SourceMarkdown))
			}
		}
		// The bundled repair digests describe canonical JSON before conversion.
		var original any
		if err := json.Unmarshal([]byte(row.body), &original); err != nil {
			return "", err
		}
		sum := sha256.Sum256([]byte(jsonText(original)))
		if hex.EncodeToString(sum[:]) == m.digests[row.block] {
			var pinned bool
			err := m.tx.QueryRow(`SELECT EXISTS(SELECT 1 FROM translation_previous WHERE document_id=? AND block_id=? AND source_hash=?)
 OR EXISTS(SELECT 1 FROM annotations WHERE document_id=? AND instr(json_extract(body,'$.location'),?)>0)`, m.doc, row.block, row.hash, m.doc, row.block).Scan(&pinned)
			if err != nil {
				return "", err
			}
			if !pinned {
				return jsonText(item), nil
			}
		}
	}
	delete(fields, "sentences")
	fields["target"] = json.RawMessage(jsonText(old.Target))
	return jsonText(fields), nil
}

func (m *blockMigration) joinTarget(old *oldText) error {
	if len(old.Sentences) == 0 {
		return nil
	}
	var text strings.Builder
	b := m.blocks[old.BlockID]
	for i, part := range old.Sentences {
		if part.Target == nil {
			return errors.New("missing translation fragment")
		}
		value := *part.Target
		if i == len(old.Sentences)-1 {
			if entry := b.tocEntry(); entry != nil && (old.SourceHash == b.translationParagraph().SourceHash || old.SourceHash == translationHash(b.prose())) {
				if i > 0 && strings.TrimSpace(value) == entry.Page {
					value = ""
				} else if prefix, ok := strings.CutSuffix(value, entry.Page); ok && translatedLeader.MatchString(prefix) {
					value = strings.TrimSpace(translatedLeader.ReplaceAllString(prefix, ""))
				}
			}
		}
		text.WriteString(value)
	}
	if old.Target != "" && old.Target != text.String() {
		return errors.New("conflicting translation formats")
	}
	old.Target = text.String()
	return nil
}

// Progress and chat are navigation addresses. Preserve all unrelated fields
// and never synthesize a character selection from a paragraph address.
func (m *blockMigration) navigation() error {
	for _, item := range []struct{ table, column, path, key string }{{"documents", "progress", "$", "id"}, {"messages", "body", "$.readingLocation", "document_id"}} {
		p := item.path
		query := fmt.Sprintf(`UPDATE %[1]s SET %[2]s=json_set(%[2]s,'%[3]s',json_remove(json_patch(json_extract(%[2]s,'%[3]s'),
 json_object('reflowBlockId',coalesce(json_extract(%[2]s,'%[3]s.reflowBlockId'),json_extract(%[2]s,'%[3]s.translation.ranges[0].blockId'),json_extract(%[2]s,'%[3]s.translation.blockId'),json_extract(%[2]s,'%[3]s.sentenceLink.parts[0].blockId')))),
 '$.translation','$.sentenceLink')) WHERE %[4]s=? AND (json_type(%[2]s,'%[3]s.translation')='object' OR json_type(%[2]s,'%[3]s.sentenceLink')='object')`, item.table, item.column, p, item.key)
		if _, err := m.tx.Exec(query, m.doc); err != nil {
			return err
		}
	}
	return nil
}
