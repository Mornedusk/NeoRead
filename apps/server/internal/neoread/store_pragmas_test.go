package neoread

import "testing"

func TestOpenStorePragmas(t *testing.T) {
	root := t.TempDir()
	for range 2 {
		store, err := OpenStore(root)
		if err != nil {
			t.Fatal(err)
		}
		for pragma, want := range map[string]string{
			"journal_mode": "wal", "synchronous": "1", "foreign_keys": "1", "busy_timeout": "5000",
			"cache_size": "-64000", "temp_store": "2", "mmap_size": "268435456",
		} {
			var got string
			if err := store.DB.QueryRow("PRAGMA " + pragma).Scan(&got); err != nil || got != want {
				t.Errorf("PRAGMA %s = %q, want %q (err %v)", pragma, got, want, err)
			}
		}
		if err := store.DB.Close(); err != nil {
			t.Fatal(err)
		}
	}
}
