package neoread

import (
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

func migrationValue(t *testing.T, s *Store, query string, args ...any) string {
	t.Helper()
	var out string
	if err := s.DB.QueryRow(query, args...).Scan(&out); err != nil {
		t.Fatal(query, err)
	}
	return out
}
func TestBlockMigrationRoundTrip(t *testing.T) {
	root := t.TempDir()
	old := legacyBlockLibrary(t, root)
	originalPDF := migrationValue(t, old, "SELECT body FROM annotations WHERE id='pdf-rect'")
	old.Close()
	var snapshot string
	for restart := range 2 {
		var ticks int
		s, err := openStore(root, func(n int) {
			if n <= ticks {
				t.Fatal("heartbeat not monotonic")
			}
			ticks = n
		})
		if err != nil {
			t.Fatal(err)
		}
		if (restart == 0) != (ticks > 0) {
			t.Fatal(restart, ticks)
		}
		check := func(query, want string) {
			t.Helper()
			if got := migrationValue(t, s, query); got != want {
				t.Errorf("%s got %s want %s", query, got, want)
			}
		}
		check("PRAGMA quick_check", "ok")
		if e := s.DB.QueryRow("PRAGMA foreign_key_check").Scan(); !errors.Is(e, sql.ErrNoRows) {
			t.Fatal(e)
		}
		check("SELECT count(*) FROM annotations", "14")
		check("SELECT count(*) FROM translations", "10")
		check("SELECT count(*) FROM translation_previous", "2")
		check("SELECT body FROM annotations WHERE id='pdf-rect'", originalPDF)
		check("SELECT checked FROM annotation_recovery", "0")
		check("SELECT value FROM settings WHERE key='neoread'", `{"appearance":"dark","extra":7}`)
		for _, table := range []string{"translations", "translation_previous"} {
			check("SELECT count(*) FROM "+table+" WHERE json_type(body,'$.sentences') IS NOT NULL OR json_type(body,'$.target') IS NOT 'text'", "0")
		}
		check(`SELECT json_extract(body,'$.target') FROM translations WHERE block_id='p1-b6'`, "简介")
		check(`SELECT json_extract(body,'$.target') FROM translations WHERE document_id LIKE 'b%'`, "回收站译文")
		check(`SELECT json_extract(body,'$.target') FROM translations WHERE status='failed'`, "")
		check(`SELECT json_extract(body,'$.target') FROM translation_previous WHERE json_extract(body,'$.extra.version')=7`, "甲😀乙 **结论** $a+b$。")
		check(`SELECT json_extract(body,'$.target') FROM translations WHERE block_id='p1-b1' AND document_id LIKE 'a%' AND status='complete'`, "异键旧译文")
		check(`SELECT json_extract(body,'$.tableMarkdown') FROM translations WHERE block_id='p1-b3' AND priority=1 AND conversion_page=1 AND layout_order=3`, "| A |\n|---|\n| B |")
		check(`SELECT json_extract(body,'$.ocrText') FROM translations WHERE ocr_required=1`, "Scanned prose.")
		check(`SELECT json_extract(body,'$.formulaMarkdown') FROM translations WHERE block_id='p1-b5'`, "$$x$$")
		check(`SELECT json_extract(progress,'$.extra') FROM documents WHERE percentage=.42 AND json_type(progress,'$.translation') IS NULL`, "17")
		check(`SELECT json_extract(body,'$.content') FROM messages WHERE json_type(body,'$.readingLocation.translation') IS NULL AND json_extract(body,'$.readingLocation.reflowBlockId')='p1-b1'`, "保留这条回答和 sentenceIndexes 字样。")
		check(`SELECT count(*) FROM annotations WHERE json_type(body,'$.location.sentenceLink') IS NOT NULL OR json_type(body,'$.location.translation.blockId') IS NOT NULL OR instr(body,'sentenceIndexes')>0`, "0")
		check(`SELECT json_extract(body,'$.unknown') FROM annotations WHERE id='multi' AND json_extract(body,'$.answerId')='answer' AND json_extract(body,'$.tags[0]')='研究' AND json_extract(body,'$.resolved')=1`, "preserve")
		check(`SELECT json_extract(body,'$.quote') FROM annotations WHERE id='recovered'`, "旧结论")
		check(`SELECT json_extract(body,'$.location.sourceAnchors[0].source') FROM annotations WHERE id='mixed'`, "First")
		check(`SELECT json_extract(body,'$.quote') FROM annotations WHERE id='source-link' AND json_type(body,'$.location.rects')='array' AND json_type(body,'$.location.translation') IS NULL`, "First sentence.")
		check(`SELECT json_extract(body,'$.quote') FROM annotations WHERE id='target-link' AND json_type(body,'$.location.translation')='object'`, "乙")
		check(`SELECT json_extract(body,'$.location.sourceAnchors[0].source') FROM annotations WHERE id!='target-link' AND json_extract(body,'$.note')='笔记 target-link' AND json_type(body,'$.location.rects') IS NULL`, "First sentence.")
		check(`SELECT json_extract(body,'$.quote') FROM annotations WHERE id!='source-link' AND json_extract(body,'$.note')='笔记 source-link'`, "甲😀乙 ")
		for _, tc := range []struct {
			id                string
			index, start, end int
			quote             string
			pending           bool
		}{
			{"single", 0, 3, 4, "乙", false}, {"multi", 1, 4, 7, "重复词", false}, {"whole", 0, 0, 8, "重复词与重复词。", false}, {"recovered", 0, 5, 7, "结论", false}, {"table-prefix", 0, 5, 7, "统计", false}, {"duplicate", 0, -1, -1, "重复词", true}, {"missing-page", 0, 0, 3, "未解析", true}, {"archived", 0, 0, 5, "回收站译文", false},
		} {
			var a Annotation
			if err = json.Unmarshal([]byte(migrationValue(t, s, "SELECT body FROM annotations WHERE id=?", tc.id)), &a); err != nil {
				t.Fatal(err)
			}
			part := recoveredMark(t, a).Ranges[tc.index]
			start, end := part.offsets()
			if start != tc.start || end != tc.end || part.Quote != tc.quote || part.Unresolved != tc.pending || part.WholeBlock || a.Note != "笔记 "+tc.id {
				t.Errorf("%s: %+v %d..%d", tc.id, part, start, end)
			}
		}
		got := migrationValue(t, s, "SELECT group_concat(body,'') FROM (SELECT body FROM annotations ORDER BY id)")
		if restart > 0 && got != snapshot {
			t.Fatal("reopen changed annotations")
		}
		snapshot = got
		s.Close()
	}
}

func TestBlockMigrationRollbackAndResume(t *testing.T) {
	for _, event := range []string{"UPDATE ON translation_previous", "INSERT ON annotations", "UPDATE ON translations WHEN OLD.document_id LIKE 'b%'"} {
		t.Run(event, func(t *testing.T) {
			root := t.TempDir()
			s := legacyBlockLibrary(t, root)
			if _, err := s.DB.Exec("CREATE TRIGGER inject BEFORE " + event + " BEGIN SELECT RAISE(ABORT,'injected'); END"); err != nil {
				t.Fatal(err)
			}
			if err := s.migrateBlockTranslations(nil); err == nil || !strings.Contains(err.Error(), "injected") {
				t.Fatal(err)
			}
			late := strings.Contains(event, "WHEN")
			if late {
				if got := migrationValue(t, s, "SELECT json_extract(value,'$.last') FROM settings WHERE key=?", blockMigrationKey); got != legacyBlockDocument {
					t.Fatal(got)
				}
			} else {
				if got := migrationValue(t, s, "SELECT count(*) FROM settings WHERE key=?", blockMigrationKey); got != "0" {
					t.Fatal(got)
				}
				if got := migrationValue(t, s, "SELECT count(*) FROM annotations"); got != "12" {
					t.Fatal(got)
				}
				if got := migrationValue(t, s, "SELECT count(*) FROM translations WHERE json_type(body,'$.sentences')='array'"); got != "10" {
					t.Fatal(got)
				}
				if got := migrationValue(t, s, "SELECT checked FROM annotation_recovery"); got != "1" {
					t.Fatal(got)
				}
			}
			if _, err := s.DB.Exec("DROP TRIGGER inject"); err != nil {
				t.Fatal(err)
			}
			s.Close()
			next, err := OpenStore(root)
			if err != nil {
				t.Fatal(err)
			}
			defer next.Close()
			if got := migrationValue(t, next, "SELECT count(*) FROM annotations"); got != "14" {
				t.Fatal(got)
			}
		})
	}
}
func TestBlockMigrationWithoutLayoutOrCurrentRows(t *testing.T) {
	s := legacyBlockLibrary(t, ":memory:")
	if _, err := s.DB.Exec("DELETE FROM translations"); err != nil {
		t.Fatal(err)
	}
	if err := s.migrateBlockTranslations(nil); err != nil {
		t.Fatal(err)
	}
	if got := migrationValue(t, s, `SELECT count(*) FROM translation_previous WHERE json_type(body,'$.target')='text'`); got != "2" {
		t.Fatal(got)
	}
	if got := migrationValue(t, s, `SELECT json_extract(body,'$.location.translation.ranges[0].unresolved') FROM annotations WHERE id='archived'`); got != "1" {
		t.Fatal(got)
	}
	if got := migrationValue(t, s, `SELECT json_extract(body,'$.location.unresolved') FROM annotations WHERE id!='target-link' AND json_extract(body,'$.note')='笔记 target-link'`); got != "1" {
		t.Fatal(got)
	}
}
