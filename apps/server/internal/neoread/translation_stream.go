package neoread

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"os"
	"sync"
	"sync/atomic"
	"time"
)

// Register before reading the snapshot so concurrent commits queue behind it.
type translationFeed struct {
	// Protect only the subscriber registry and in-memory delivery. Never nest SQLite resources.
	mu          sync.Mutex
	sequence    uint64
	subscribers map[string]translationSubscribers
}
type translationSubscribers map[*translationSubscription]struct{}

// All queues are already stopped. Only frames admitted before retirement
// can hold a write lock, each with its own deadline. Never wait under feed.mu.
func (retired translationSubscribers) waitWrites() {
	for sub := range retired {
		sub.writeMu.Lock()
		sub.writeMu.Unlock()
	}
}

type translationSubscription struct {
	*translationQueue
	generation     string
	watermark      uint64
	pinned         atomic.Bool
	baseline       map[string]translationDescription
	blocks         map[string]translationDescription
	idle, replaced bool
}

func (s *translationService) subscribeTranslations(id string) ([]TranslationBlock, *translationQueue, func(), error) {
	for {
		sub, unsubscribe := s.feed.register(id)
		items, valid, err := s.translationSnapshot(id, sub)
		if err == nil && valid {
			return items, sub.translationQueue, unsubscribe, nil
		}
		unsubscribe()
		if err != nil {
			return nil, nil, nil, err
		}
	}
}

// A snapshot attempt owns one registration. Replacement atomically retires all
// registrations, including attempts still decoding an older disk snapshot.
func (s *translationService) translationSnapshot(id string, sub *translationSubscription) ([]TranslationBlock, bool, error) {
	m, err := s.cachedLayout(id)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, false, err
	}
	tx, err := s.Store.DB.readers.Begin()
	if err != nil {
		return nil, false, err
	}
	defer tx.Rollback()
	if valid, err := s.pinSnapshot(id, sub, m, tx); !valid {
		return nil, false, err
	}
	return s.finishSnapshot(id, sub, m, tx)
}

func (s *translationService) finishSnapshot(id string, sub *translationSubscription, m layoutManifest, tx *sql.Tx) ([]TranslationBlock, bool, error) {
	rows, err := loadTranslationRows(tx, id, nil, true)
	if err != nil {
		return nil, false, err
	}
	if err = tx.Rollback(); err != nil {
		return nil, false, err
	}
	items := make([]TranslationBlock, 0, len(m.Blocks))
	baseline := make(map[string]translationDescription, len(m.Blocks))
	for _, b := range m.Blocks {
		d := describeTranslation(b)
		// OCR and translation must come from the very same WAL snapshot.
		if d.kind == conversionOCR {
			if scan, ok := rows.current[translationKey{b.ID, d.conversionHash}]; ok && scan.Status == "complete" {
				b.Text = scan.OCRText
				d = describeTranslation(b)
			}
		}
		baseline[b.ID] = d
		if item, ok := composeTranslation(d, rows, readingView, sub.idle, sub.replaced); ok {
			items = append(items, item)
		}
	}
	s.feed.mu.Lock()
	defer s.feed.mu.Unlock()
	if _, ok := s.feed.subscribers[id][sub]; !ok || sub.generation != m.Run {
		return nil, false, nil
	}
	sub.baseline = baseline
	sub.resume()
	return items, true, nil
}

// The first SELECT pins SQLite's read view. If a commit crossed registration
// and that SELECT, retry instead of replaying anything below the watermark.
func (s *translationService) pinSnapshot(id string, sub *translationSubscription, m layoutManifest, tx *sql.Tx) (bool, error) {
	var chapter bool
	if err := tx.QueryRow("SELECT by_chapter FROM documents WHERE id=? AND type='pdf' AND deleted_at=''", id).Scan(&chapter); err != nil {
		return false, err
	}
	sub.generation = m.Run
	sub.replaced = m.Run != ""
	sub.idle = chapter || sub.replaced
	// Publish immutable snapshot metadata without entering the feed while
	// the WAL read transaction owns a connection. A publisher that observed
	// an unpinned attempt retires it, so its snapshot cannot be accepted.
	sub.pinned.Store(true)
	return !sub.stopped(), nil
}

func (s *translationFeed) hasSubscribers(id string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.subscribers[id]) > 0
}
func (s *translationFeed) reset(id string) {
	s.mu.Lock()
	retired := s.resetLocked(id)
	s.mu.Unlock()
	retired.waitWrites()
}
func (s *translationFeed) resetLocked(id string) translationSubscribers {
	retired := s.subscribers[id]
	for sub := range retired {
		sub.stop()
	}
	delete(s.subscribers, id)
	return retired
}
func (s *translationFeed) register(id string) (*translationSubscription, func()) {
	sub := &translationSubscription{translationQueue: newTranslationQueue(), blocks: map[string]translationDescription{}}
	sub.buffering = true
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.subscribers == nil {
		s.subscribers = map[string]translationSubscribers{}
	}
	if s.subscribers[id] == nil {
		s.subscribers[id] = translationSubscribers{}
	}
	sub.watermark = s.sequence
	s.subscribers[id][sub] = struct{}{}
	return sub, func() {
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
	if len(changes) == 0 || !s.feed.hasSubscribers(id) {
		return
	}
	ids := make([]string, len(changes))
	for i, item := range changes {
		ids[i] = item.BlockID
	}
	m, err := s.readTranslationBlocks(id, ids)
	if err == nil {
		err = s.publishBlocks(id, m, changes)
	}
	if err != nil {
		s.diagnosticEvent(slog.LevelError, "translation.stream_refresh_failed", "documentId", id, "phase", "snapshot")
		s.feed.reset(id)
	}
}

func (s *translationService) publishBlocks(id string, m layoutManifest, changes []TranslationBlock) error {
	if !s.feed.hasSubscribers(id) {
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
	s.feed.mu.Lock()
	defer s.feed.mu.Unlock()
	s.feed.sequence++
	for sub := range s.feed.subscribers[id] {
		if !sub.pinned.Load() {
			delete(s.feed.subscribers[id], sub)
			sub.stop()
			continue
		}
		if sub.generation != m.Run || s.feed.sequence <= sub.watermark {
			continue
		}
		sub.watermark = s.feed.sequence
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
	items, events, unsubscribe, err := s.subscribeTranslations(d.ID)
	if err != nil {
		fail(w, 500, "无法读取译文")
		return
	}
	defer unsubscribe()
	controller := http.NewResponseController(w)
	defer controller.SetWriteDeadline(time.Time{})
	// Prepare the entire frame before admission, including the SSE terminator.
	writeFrame := func(frame []byte) error {
		if err := controller.SetWriteDeadline(time.Now().Add(10 * time.Second)); err != nil {
			return err
		}
		events.writeMu.Lock()
		defer events.writeMu.Unlock()
		if events.stopped() {
			return io.ErrClosedPipe
		}
		if _, err := w.Write(frame); err != nil {
			return err
		}
		return controller.Flush()
	}
	send := func(event string, value any) error {
		var frame bytes.Buffer
		frame.WriteString("event: ")
		frame.WriteString(event)
		frame.WriteString("\ndata: ")
		if err := json.NewEncoder(&frame).Encode(value); err != nil {
			return err
		}
		frame.WriteByte('\n')
		return writeFrame(frame.Bytes())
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
		case <-events.done:
			return
		case block, ok := <-events.ch:
			if !ok || events.stopped() {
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
			if writeFrame([]byte(": keepalive\n\n")) != nil {
				return
			}
		}
	}
}
