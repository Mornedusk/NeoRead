package neoread

import (
	"os"
	"path/filepath"
	"testing"
)

const legacyBlockDocument = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

// Populate both tables and the old location-bearing records without marshaling
// any application types. File-backed callers can close and reopen for migration.
func legacyBlockLibrary(t *testing.T, root string) *Store {
	t.Helper()
	store, err := OpenStore(root)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { store.Close() })
	sql, err := os.ReadFile("testdata/legacy_block_translation.sql")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = store.DB.Exec("DELETE FROM settings WHERE key='migration:block-target:v1';" + string(sql)); err != nil {
		t.Fatal(err)
	}
	if root != ":memory:" {
		dir := filepath.Join(root, "cache", legacyBlockDocument, "analysis")
		if err = os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
		manifest, err := os.ReadFile("testdata/legacy_block_manifest.json")
		if err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(filepath.Join(dir, "manifest.json"), manifest, 0600); err != nil {
			t.Fatal(err)
		}
	}
	return store
}

func TestLegacyBlockLibrary(t *testing.T) {
	for _, name := range []string{"memory", "disk"} {
		t.Run(name, func(t *testing.T) {
			root := ":memory:"
			if name == "disk" {
				root = t.TempDir()
			}
			store := legacyBlockLibrary(t, root)
			if root != ":memory:" {
				m, err := readValidatedLayout(filepath.Join(root, "cache", legacyBlockDocument, "analysis", "manifest.json"))
				if err != nil || len(m.Blocks) != 6 || m.Blocks[5].tocEntry() == nil {
					t.Fatal(m, err)
				}
			}
			for query, want := range map[string]int{
				"SELECT count(*) FROM translations WHERE json_type(body,'$.sentences')='array'": 10,
				"SELECT count(*) FROM translation_previous":                                     2,
				"SELECT count(*) FROM translations t JOIN translation_previous p USING(document_id,block_id,source_hash) WHERE t.status='failed' AND json_extract(p.body,'$.sentences[0].target')='甲😀乙 '": 1,
				"SELECT count(*) FROM translations WHERE block_id='p1-b3'":                                                                                                                     2,
				"SELECT count(*) FROM translations WHERE json_extract(body,'$.conversion') IN ('ocr','table','formula')":                                                                       3,
				"SELECT count(*) FROM annotations":                                                                                                                                             12,
				"SELECT count(*) FROM annotations WHERE json_type(body,'$.location.sentenceLink')='object'":                                                                                    2,
				"SELECT count(*) FROM annotations a JOIN documents d ON a.document_id=d.id WHERE d.deleted_at<>''":                                                                             1,
				"SELECT count(*) FROM messages m JOIN annotations a ON json_extract(a.body,'$.answerId')=m.id WHERE json_type(m.body,'$.readingLocation.translation.sentenceIndexes')='array'": 1,
				"SELECT count(*) FROM documents WHERE json_type(progress,'$.translation.sentenceIndexes')='array'":                                                                             1,
				"SELECT json_extract(value,'$.linkTranslationAnnotations') FROM settings WHERE key='neoread'":                                                                                  1,
				"SELECT count(*) FROM pragma_foreign_key_check":                                                                                                                                0,
			} {
				var got int
				if err := store.DB.QueryRow(query).Scan(&got); err != nil || got != want {
					t.Fatalf("%s = %d, want %d: %v", query, got, want, err)
				}
			}
		})
	}
}
