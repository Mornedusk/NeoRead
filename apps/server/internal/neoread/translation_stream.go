package neoread

import (
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"sync"
	"time"
)

// Register before reading the snapshot so concurrent commits queue behind it.
type translationFeed struct {
	mu          sync.Mutex
	subscribers map[string]map[*translationSubscription]struct{}
}
type translationSubscription struct {
	*translationQueue
	baseline       map[string]translationDescription
	blocks         map[string]translationDescription
	idle, replaced bool
}

func (s *translationService) subscribeTranslations(id string) ([]TranslationBlock, <-chan TranslationBlock, func(), error) {
	d, err := s.Store.ActiveDocument(id)
	if err != nil {
		return nil, nil, nil, err
	}
	initial, err := s.cachedLayout(id)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, nil, nil, err
	}
	sub := &translationSubscription{translationQueue: newTranslationQueue(), blocks: map[string]translationDescription{}, idle: d.ByChapter || initial.Run != "", replaced: initial.Run != ""}
	sub.buffering = true
	unsubscribe := s.feed.register(id, sub)
	// Read again after registration to include pages published during setup.
	m, err := s.readLayout(id)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		unsubscribe()
		return nil, nil, nil, err
	}
	baseline := make(map[string]translationDescription, len(m.Blocks))
	for _, b := range m.Blocks {
		baseline[b.ID] = describeTranslation(b)
	}
	items, err := s.visibleTranslations(id, m)
	if err != nil {
		unsubscribe()
		return nil, nil, nil, err
	}
	s.feed.mu.Lock()
	sub.baseline = baseline
	sub.resume()
	s.feed.mu.Unlock()
	return items, sub.ch, unsubscribe, nil
}
func (s *translationFeed) register(id string, sub *translationSubscription) func() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.subscribers == nil {
		s.subscribers = map[string]map[*translationSubscription]struct{}{}
	}
	if s.subscribers[id] == nil {
		s.subscribers[id] = map[*translationSubscription]struct{}{}
	}
	s.subscribers[id][sub] = struct{}{}
	return func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		sub.stop()
		delete(s.subscribers[id], sub)
		if len(s.subscribers[id]) == 0 {
			delete(s.subscribers, id)
		}
	}
}

// Read only affected rows once for all subscribers. A committed write is never reported as a save failure
// if a subsequent refresh fails.
func (s *translationService) publishChanges(id string, changes []TranslationBlock) {
	if len(changes) == 0 || len(s.feed.subscribers[id]) == 0 {
		return
	}
	ids := make([]string, len(changes))
	for i, item := range changes {
		ids[i] = item.BlockID
	}
	layout, err := s.indexedLayout(id)
	var m layoutManifest
	if err == nil {
		m = layout.selectIDs(ids)
		err = s.applyScanText(id, m.Blocks)
	}
	if err == nil {
		err = s.publishBlocks(id, m, changes)
	}
	if err != nil {
		s.diagnosticEvent(slog.LevelError, "translation.stream_refresh_failed", "documentId", id, "phase", "snapshot")
		for sub := range s.feed.subscribers[id] {
			sub.stop()
		}
		delete(s.feed.subscribers, id)
	}
}

func (s *translationService) publishBlocks(id string, m layoutManifest, changes []TranslationBlock) error {
	if len(s.feed.subscribers[id]) == 0 {
		return nil
	}
	descriptions := map[string]translationDescription{}
	for _, b := range m.Blocks {
		descriptions[b.ID] = describeTranslation(b)
	}
	ids := m.blockIDs()
	if changes != nil {
		ids = ids[:0]
		for _, t := range changes {
			ids = append(ids, t.BlockID)
		}
	}
	rows, err := loadTranslationRows(s.Store.DB, id, ids, true)
	if err != nil {
		return err
	}
	for sub := range s.feed.subscribers[id] {
		for i, blockID := range ids {
			d, known := sub.blocks[blockID]
			if !known {
				d, known = sub.baseline[blockID]
			}
			// A scan gains a text key only once its crop is recognized.
			next := descriptions[blockID]
			if !known || (d.kind == conversionOCR && d.conversionHash == next.conversionHash) {
				d, known = descriptions[blockID]
				if known {
					sub.blocks[blockID] = d
				}
			}
			if changes != nil {
				t := changes[i]
				// Prose can arrive before its layout announcement. Do not pin a
				// provisional key: a later descriptor may also contain a conversion.
				if !known && t.Conversion == "" {
					d = translationDescription{id: blockID, textHash: t.SourceHash}
				}
				if t.SourceHash != d.textHash && t.SourceHash != d.conversionHash {
					continue
				}
			}
			item, ok := composeTranslation(d, rows, readingView, sub.idle, sub.replaced)
			if !ok {
				continue
			}
			sub.push(item)
		}
	}
	return nil
}

func (s *translationService) streamTranslations(w http.ResponseWriter, r *http.Request) {
	d, err := s.Store.ActiveDocument(r.PathValue("id"))
	if err != nil {
		fail(w, 404, "文档不存在")
		return
	}
	items, ch, unsubscribe, err := s.subscribeTranslations(d.ID)
	if err != nil {
		fail(w, 500, "无法读取译文")
		return
	}
	defer unsubscribe()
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
			if send("translation", block) != nil {
				return
			}
		case <-heartbeat.C:
			if _, err = s.Store.ActiveDocument(d.ID); err != nil {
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
