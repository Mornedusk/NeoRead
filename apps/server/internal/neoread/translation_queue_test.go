package neoread

import (
	"fmt"
	"testing"
	"time"
)

func TestTranslationBurst(t *testing.T) {
	q := newTranslationQueue()
	defer q.stop()
	for _, status := range []string{"idle", "pending", "complete"} {
		for i := range 500 {
			q.push(TranslationBlock{BlockID: fmt.Sprint(i), Status: status})
		}
	}
	seen := map[string]bool{}
	timer := time.After(2 * time.Second)
	for len(seen) < 500 {
		select {
		case item, ok := <-q.ch:
			if !ok || seen[item.BlockID] {
				t.Fatal("closed or regressed", item.BlockID)
			}
			if item.Status == "complete" {
				seen[item.BlockID] = true
			}
		case <-timer:
			t.Fatal("missing final states", len(seen))
		}
	}
}

func TestTranslationStopDuringBurst(t *testing.T) {
	q := newTranslationQueue()
	for i := range 500 {
		q.push(TranslationBlock{BlockID: fmt.Sprint(i)})
	}
	q.stop()
	q.stop()
	timeout := time.After(time.Second)
	for {
		select {
		case _, ok := <-q.ch:
			if !ok {
				return
			}
		case <-timeout:
			t.Fatal("drain did not stop")
		}
	}
}

func TestTranslationSnapshotOverlap(t *testing.T) {
	q := newTranslationQueue()
	defer q.stop()
	q.buffering = true
	for _, status := range []string{"idle", "complete"} {
		q.push(TranslationBlock{BlockID: "b", Status: status})
	}
	q.resume()
	select {
	case item := <-q.ch:
		if item.Status != "complete" {
			t.Fatal(item.Status)
		}
	case <-time.After(time.Second):
		t.Fatal("missing update")
	}
}
