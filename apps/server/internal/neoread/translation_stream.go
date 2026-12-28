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

// Text edits coordinate with annotation reconciliation via mu. Each stream
// serializes its initial snapshot with delivery for just that document.
type translationFeed struct {
	mu          sync.Mutex
	registry    sync.Mutex
	subscribers map[string]map[*translationSubscription]struct{}
}
type translationSubscription struct {
	ch             chan TranslationBlock
	blocks         map[string]translationDescription
	idle, replaced bool
}

func (s *translationService) subscribeTranslations(id string) ([]TranslationBlock, <-chan TranslationBlock, func(), error) {
	defer s.Store.processingLocks.lock(id)()
	m, err := s.readLayout(id)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, nil, nil, err
	}
	d, err := s.Store.ActiveDocument(id)
	if err != nil {
		return nil, nil, nil, err
	}
	items, err := s.visibleTranslations(id, m)
	byChapter := d.ByChapter
	feed := s.feed
	if err != nil {
		return nil, nil, nil, err
	}
	sub := &translationSubscription{ch: make(chan TranslationBlock, 64), blocks: map[string]translationDescription{}, idle: byChapter || m.Run != "", replaced: m.Run != ""}
	for _, b := range m.Blocks {
		sub.blocks[b.ID] = describeTranslation(b)
	}
	feed.registry.Lock()
	if feed.subscribers == nil {
		feed.subscribers = map[string]map[*translationSubscription]struct{}{}
	}
	if feed.subscribers[id] == nil {
		feed.subscribers[id] = map[*translationSubscription]struct{}{}
	}
	feed.subscribers[id][sub] = struct{}{}
	feed.registry.Unlock()
	unsubscribe := func() {
		defer s.Store.processingLocks.lock(id)()
		feed.registry.Lock()
		defer feed.registry.Unlock()
		delete(feed.subscribers[id], sub)
		if len(feed.subscribers[id]) == 0 {
			delete(feed.subscribers, id)
		}
	}
	return items, sub.ch, unsubscribe, nil
}

// Registration and delivery are serialized per document. The registry
// protects only map access, never a snapshot query or a slow subscriber.
func (f *translationFeed) listeners(id string) map[*translationSubscription]struct{} {
	f.registry.Lock()
	defer f.registry.Unlock()
	return f.subscribers[id]
}

// Callers hold the document lock from mutation through delivery.
// Read only affected rows once for all subscribers. A slow reader reconnects
// for a fresh snapshot. A committed write is never reported as a save failure
// if a subsequent refresh fails.
func (s *translationService) publishChanges(id string, changes []TranslationBlock) {
	if len(changes) == 0 || len(s.feed.listeners(id)) == 0 {
		return
	}
	ids := make([]string, len(changes))
	for i, item := range changes {
		ids[i] = item.BlockID
	}
	m, err := s.cachedLayout(id)
	if err == nil {
		m = selectTranslationBlocks(m, ids)
		err = s.applyScanText(id, m.Blocks)
	}
	if err == nil {
		err = s.publishBlocks(id, m, changes)
	}
	if err != nil {
		s.diagnosticEvent(slog.LevelError, "translation.stream_refresh_failed", "documentId", id, "phase", "snapshot")
		for sub := range s.feed.listeners(id) {
			close(sub.ch)
		}
		s.feed.registry.Lock()
		delete(s.feed.subscribers, id)
		s.feed.registry.Unlock()
	}
}

func (s *translationService) publishBlocks(id string, m layoutManifest, changes []TranslationBlock) error {
	if len(s.feed.listeners(id)) == 0 {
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
subscribers:
	for sub := range s.feed.listeners(id) {
		for i, blockID := range ids {
			d, known := sub.blocks[blockID]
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
			select {
			case sub.ch <- item:
			default:
				delete(s.feed.listeners(id), sub)
				close(sub.ch)
				continue subscribers
			}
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
