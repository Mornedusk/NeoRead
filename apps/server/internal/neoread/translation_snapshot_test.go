package neoread

import (
	"context"
	"database/sql"
	"fmt"
	"path/filepath"
	"testing"
	"time"
)

func TestSnapshotGenerationAndWatermark(t *testing.T) {
	for _, replace := range []bool{false, true} {
		s, _, m := translationFixture(t)
		svc := s.translation
		old := newTranslation(m.Blocks[0])
		old.Status = "running"
		early, stopEarly := svc.feed.register("doc")
		if err := svc.saveTranslation("doc", old, layoutManifest{}); err != nil {
			t.Fatal(err)
		}
		if _, valid, err := svc.translationSnapshot("doc", early); valid || err != nil {
			t.Fatal("commit crossed registration", valid, err)
		}
		stopEarly()
		sub, stop := svc.feed.register("doc")
		defer stop()
		tx, err := s.Store.DB.readers.Begin()
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback()
		if valid, err := svc.pinSnapshot("doc", sub, m, tx); !valid || err != nil {
			t.Fatal(valid, err)
		}
		old.Status = "failed"
		if err := svc.saveTranslation("doc", old, layoutManifest{}); err != nil {
			t.Fatal(err)
		}
		if replace {
			work := t.TempDir()
			next := m.clone()
			next.Blocks[0].Text = "Replacement paragraph."
			for name, body := range map[string]string{"paper.md": "replacement", "manifest.json": jsonText(next)} {
				if err := atomicFile(filepath.Join(work, name), []byte(body)); err != nil {
					t.Fatal(err)
				}
			}
			if err := s.processing.publishLayout(t.Context(), "doc", work, layoutTarget{run: id()}); err != nil {
				t.Fatal(err)
			}
			if _, valid, err := svc.finishSnapshot("doc", sub, m, tx); err != nil || valid {
				t.Fatal("old generation accepted", err)
			}
			if _, open := <-sub.ch; open {
				t.Fatal("stale buffered event")
			}
			snapshot, events, closeStream, err := svc.subscribeTranslations("doc")
			if err != nil {
				t.Fatal(err)
			}
			defer closeStream()
			fresh := newTranslation(next.Blocks[0])
			if snapshot[0].SourceHash != fresh.SourceHash {
				t.Fatal("stale snapshot", snapshot)
			}
			fresh.Status = "complete"
			fresh.Target = "新"
			if err := svc.saveTranslation("doc", fresh, layoutManifest{}); err != nil {
				t.Fatal(err)
			}
			select {
			case got := <-events.ch:
				if got.SourceHash != fresh.SourceHash || got.Status != "complete" {
					t.Fatal(got)
				}
			case <-time.After(time.Second):
				t.Fatal("replacement event filtered")
			}
		} else {
			snapshot, valid, err := svc.finishSnapshot("doc", sub, m, tx)
			if err != nil || !valid || snapshot[0].Status != "running" {
				t.Fatal("inconsistent snapshot", snapshot, err)
			}
			select {
			case got := <-sub.ch:
				if got.Status != "failed" {
					t.Fatal(got)
				}
			case <-time.After(time.Second):
				t.Fatal("missing post-snapshot commit")
			}
		}
	}
}

// Queue more snapshots than the WAL pool can serve, then let a committed
// writer wait behind them for its projection. Neither side may own feed.mu
// while waiting for a connection, or retain a reader while entering the feed.
func TestTranslationSnapshotsSaturateReadersDuringWrite(t *testing.T) {
	s, _, m := translationFixture(t)
	svc, pool := s.translation, s.Store.DB.readers
	n := pool.Stats().MaxOpenConnections
	if n < 8 {
		t.Fatal("expected at least eight readers", n)
	}
	var held []*sql.Conn
	defer func() {
		for _, c := range held {
			c.Close()
		}
	}()
	for range n {
		c, err := pool.Conn(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		held = append(held, c)
	}
	initial := pool.Stats().WaitCount
	waitFor := func(count int) {
		t.Helper()
		until := time.Now().Add(5 * time.Second)
		for pool.Stats().WaitCount < initial+int64(count) {
			if time.Now().After(until) {
				t.Fatalf("did not reach contention: %+v", pool.Stats())
			}
			time.Sleep(time.Millisecond)
		}
	}
	done := make(chan error, 2*n+1)
	for range 2 * n {
		go func() {
			items, _, stop, err := svc.subscribeTranslations("doc")
			if err == nil {
				stop()
				if len(items) != len(m.Blocks) || items[0].Status != "running" {
					err = fmt.Errorf("snapshot missed committed write: %+v", items)
				}
			}
			done <- err
		}()
	}
	waitFor(2 * n)
	item := newTranslation(m.Blocks[0])
	item.Status = "running"
	go func() { done <- svc.saveTranslation("doc", item, layoutManifest{}) }()
	waitFor(2*n + 1)
	if !svc.feed.mu.TryLock() {
		t.Fatal("publisher held feed while waiting for a reader")
	}
	svc.feed.mu.Unlock()
	for _, c := range held {
		c.Close()
	}
	held = nil
	timeout := time.After(5 * time.Second)
	for range 2*n + 1 {
		select {
		case err := <-done:
			if err != nil {
				t.Error(err)
			}
		case <-timeout:
			t.Fatal("snapshot/write deadlock", pool.Stats())
		}
	}
	if svc.feed.hasSubscribers("doc") {
		t.Fatal("leaked subscription")
	}
	// InUse may transiently include connections still opening in database/sql.
	// Prove every slot is usable instead of sampling instantaneous statistics.
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	for range n {
		c, err := pool.Conn(ctx)
		if err != nil {
			t.Fatal("reader unavailable", err)
		}
		held = append(held, c)
	}
}

func TestSnapshotReleasesWALReaderBeforeFeedCommit(t *testing.T) {
	s, _, _ := translationFixture(t)
	svc, pool := s.translation, s.Store.DB.readers
	pool.SetMaxOpenConns(1)
	sub, stop := svc.feed.register("doc")
	defer stop()
	held, err := pool.Conn(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer held.Close()
	before := pool.Stats().WaitCount
	svc.feed.mu.Lock()
	done := make(chan error, 1)
	go func() {
		_, valid, err := svc.translationSnapshot("doc", sub)
		if !valid && err == nil {
			err = fmt.Errorf("snapshot rejected without a competing publication")
		}
		done <- err
	}()
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	for pool.Stats().WaitCount == before && ctx.Err() == nil {
		time.Sleep(time.Millisecond)
	}
	held.Close()
	// The pending snapshot received the only connection. It must give it
	// back even though this goroutine is still withholding the feed lock.
	for pool.Stats().InUse != 0 && ctx.Err() == nil {
		time.Sleep(time.Millisecond)
	}
	svc.feed.mu.Unlock()
	if ctx.Err() != nil {
		t.Fatal("snapshot retained reader while waiting for feed", ctx.Err())
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}
