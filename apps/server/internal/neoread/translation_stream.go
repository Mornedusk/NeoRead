package neoread

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"sync"
	"time"
)

// mu makes the initial snapshot + subscription atomic with saves.
// A slow reader reconnects to a fresh snapshot instead of blocking generation.
func (s *translationFeed) publishTranslation(documentID string, block TranslationBlock) {
	for ch := range s.subscribers[documentID] {
		select {
		case ch <- block:
		default:
			delete(s.subscribers[documentID], ch)
			close(ch)
		}
	}
}
func (s *translationService) streamTranslations(w http.ResponseWriter, r *http.Request) {
	d, err := s.Store.Document(r.PathValue("id"))
	if err != nil || d.Type != "pdf" {
		fail(w, 404, "文档不存在")
		return
	}
	m, sourceErr := s.readLayout(d.ID)
	if sourceErr != nil {
		if !errors.Is(sourceErr, os.ErrNotExist) {
			fail(w, 500, "无法读取版面索引")
			return
		}
		m = layoutManifest{}
	}
	items, ch, unsubscribe, err := s.feed.subscribe(d.ID, func() ([]TranslationBlock, error) {
		return s.translationRecords(d.ID, m, true)
	})
	if err != nil {
		fail(w, 500, "无法读取译文")
		return
	}
	defer unsubscribe()
	// Each block owns a text row and, for images, a conversion row. Track both
	// by hash so a table's conversion and its caption each update the reader.
	expected := map[string]map[string]bool{}
	for _, item := range m.translationItems() {
		if expected[item.BlockID] == nil {
			expected[item.BlockID] = map[string]bool{}
		}
		expected[item.BlockID][item.SourceHash] = true
	}
	// Text and conversion rows of one block arrive separately; send each as
	// the block's complete entry.
	composer := newBlockComposer(m, items)
	controller := http.NewResponseController(w)
	defer controller.SetWriteDeadline(time.Time{})
	send := func(event string, value any) error {
		_ = controller.SetWriteDeadline(time.Now().Add(10 * time.Second))
		data, err := json.Marshal(value)
		if err == nil {
			_, err = fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event, data)
		}
		if err == nil {
			err = controller.Flush()
		}
		return err
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("X-Accel-Buffering", "no")
	if send("snapshot", items) != nil {
		return
	}
	heartbeat := time.NewTicker(15 * time.Second)
	defer heartbeat.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case block, ok := <-ch:
			if !ok {
				return
			}
			if hashes, known := expected[block.BlockID]; known && !hashes[block.SourceHash] {
				continue
			}
			if send("translation", composer.apply(block)) != nil {
				return
			}
		case <-heartbeat.C:
			if _, err = s.Store.Document(d.ID); err != nil {
				_ = send("error", map[string]string{"error": "文档不存在"})
				return
			}
			_ = controller.SetWriteDeadline(time.Now().Add(10 * time.Second))
			if _, err = fmt.Fprint(w, ": keepalive\n\n"); err != nil {
				return
			}
			if controller.Flush() != nil {
				return
			}
		}
	}
}

type translationFeed struct {
	mu          sync.Mutex
	subscribers map[string]map[chan TranslationBlock]struct{}
}

func (s *translationFeed) subscribe(id string, snapshot func() ([]TranslationBlock, error)) ([]TranslationBlock, <-chan TranslationBlock, func(), error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	items, err := snapshot()
	if err != nil {
		return nil, nil, nil, err
	}
	ch := make(chan TranslationBlock, 64)
	if s.subscribers == nil {
		s.subscribers = make(map[string]map[chan TranslationBlock]struct{})
	}
	if s.subscribers[id] == nil {
		s.subscribers[id] = make(map[chan TranslationBlock]struct{})
	}
	s.subscribers[id][ch] = struct{}{}
	unsubscribe := func() {
		s.mu.Lock()
		delete(s.subscribers[id], ch)
		if len(s.subscribers[id]) == 0 {
			delete(s.subscribers, id)
		}
		s.mu.Unlock()
	}
	return items, ch, unsubscribe, nil
}
