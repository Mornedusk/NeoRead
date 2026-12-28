package neoread

import (
	"context"
	"database/sql"
	"path/filepath"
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
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	if err := s.DB.QueryRowContext(ctx, "SELECT count(*) FROM settings WHERE key='pending'").Scan(&n); err != nil || n != 1 {
		t.Fatal("committed write invisible", n, err)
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

func TestReaderProbeFailureClosesBothPools(t *testing.T) {
	writer, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	db := &storeDB{writer, writer}
	if err = writer.Ping(); err != nil {
		t.Fatal(err)
	}
	if err = db.openReaders(filepath.Join(t.TempDir(), "missing", "db.sqlite")); err == nil {
		t.Fatal("opened inaccessible reader")
	}
	if db.readers == writer || writer.Ping() == nil || db.readers.Ping() == nil || writer.Stats().OpenConnections != 0 || db.readers.Stats().OpenConnections != 0 {
		t.Fatal("leaked pools after failed startup")
	}
}
