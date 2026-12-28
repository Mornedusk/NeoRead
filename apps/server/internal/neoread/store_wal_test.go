package neoread

import (
	"context"
	"testing"
	"time"
)

func TestStoreWALReaders(t *testing.T) {
	s, err := OpenStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	tx, err := s.DB.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err = tx.Exec("INSERT INTO settings VALUES('pending','1')"); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	for range 2 {
		c, err := s.DB.readers.Conn(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		var n int
		if err = c.QueryRowContext(ctx, "SELECT count(*) FROM settings WHERE key='pending'").Scan(&n); err != nil || n != 0 {
			t.Fatal(n, err)
		}
		if _, err = c.ExecContext(ctx, "DELETE FROM settings"); err == nil {
			t.Fatal("reader wrote")
		}
	}
	var n int
	if err = s.DB.QueryRowContext(ctx, "SELECT count(*) FROM settings").Scan(&n); err != nil {
		t.Fatal(err)
	}
	mem, err := OpenStore(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer mem.Close()
	if mem.DB.readers != mem.DB.DB {
		t.Fatal("split memory database")
	}
}
