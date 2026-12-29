package neoread

import (
	"context"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"neoread.local/server/internal/vision"
)

func poolFixture(t *testing.T, ocr bool, pages ...int) (*Server, layoutManifest) {
	t.Helper()
	s, _, m := formulaFixture(t)
	template := m.Blocks[0]
	m.Pages, m.Blocks, m.ParsedPages = 500, nil, nil
	for _, page := range pages {
		b := template
		b.ID, b.Page = fmt.Sprintf("p%d-b1", page), page
		b.Image = "assets/" + b.ID + ".png"
		if ocr {
			b.Label, b.OCR, b.Text = "text", true, ""
		}
		if err := os.WriteFile(filepath.Join(s.analysisDir("doc"), b.Image), []byte(b.ID), 0600); err != nil {
			t.Fatal(err)
		}
		m.Blocks = append(m.Blocks, b)
	}
	if err := os.WriteFile(filepath.Join(s.analysisDir("doc"), "manifest.json"), []byte(jsonText(m)), 0600); err != nil {
		t.Fatal(err)
	}
	s.manifests.invalidate("doc")
	if err := s.processing.queueConversions("doc", m.Blocks, false); err != nil {
		t.Fatal(err)
	}
	if err := s.processing.recoverDocumentConversions("doc"); err != nil {
		t.Fatal(err)
	}
	return s, m
}

type slottedRecognizer struct {
	*vision.Recognizer
	slots int
}

func (r slottedRecognizer) Slots() int { return r.slots }

func TestConversionPool(t *testing.T) {
	for _, slots := range []int{4, 8, vision.MaxSlots} {
		t.Run(fmt.Sprint(slots), func(t *testing.T) {
			pages := make([]int, max(8, slots))
			for i := range pages {
				pages[i] = i + 1
			}
			s, m := poolFixture(t, false, pages...)
			started := make(chan string, 16)
			release := make(chan struct{})
			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			finished := make(chan struct{})
			defer func() { cancel(); <-finished }()
			s.processing.vision = slottedRecognizer{vision.FromInference(func(ctx context.Context, _ string, crop []byte, ready func()) (string, error) {
				ready()
				started <- string(crop)
				select {
				case <-ctx.Done():
					return "", ctx.Err()
				case <-release:
					return "x", nil
				}
			}), slots}
			go func() { defer close(finished); s.processing.conversionWorker(ctx) }()
			seen := map[string]bool{}
			for len(seen) < slots {
				select {
				case id := <-started:
					if seen[id] {
						t.Fatal("duplicate", id)
					}
					seen[id] = true
				case <-ctx.Done():
					t.Fatal("pool stalled", seen)
				}
			}
			if slots != 8 {
				cancel()
				<-finished
				for _, b := range m.Blocks {
					if got := conversionStatus(t, s, b); got.Status != "pending" {
						t.Fatal(got)
					}
				}
				return
			}
			close(release)
			for {
				p, err := s.Store.processing("doc")
				if err != nil {
					t.Fatal(err)
				}
				if p.ConversionsDone == slots && p.ConversionsTotal == slots && p.Converting.Status == "complete" {
					break
				}
				select {
				case <-ctx.Done():
					t.Fatal(p)
				case <-time.After(time.Millisecond * 5):
				}
			}
			cancel()
			<-finished
			if len(started) != 0 {
				t.Fatal("duplicate claim")
			}
		})
	}
}

func TestReadingFocusOrder(t *testing.T) {
	s, m := poolFixture(t, false, 1, 248, 249, 250, 251, 252, 300)
	h := s.Handler()
	// Focus changes neither require the writer nor persist progress.
	writer, err := s.Store.DB.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Rollback()
	put := func(session, doc string, page, seq int) {
		lease := focusLease{SessionID: session, Seq: int64(seq), Generation: int64(session[0])}
		method, body := "PUT", jsonText(readingFocus{focusLease: lease, DocumentID: doc, Page: page})
		if doc == "" {
			method, body = "DELETE", jsonText(lease)
		}
		r := httptest.NewRequest(method, "http://127.0.0.1/api/reading-focus", strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+s.Token)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != 204 {
			t.Fatal(w.Code, w.Body.String())
		}
	}
	put("a", "doc", 1, 1)
	put("b", "doc", 250, 2)
	put("b", "doc", 1, 1)
	put("a", "", 0, 3)
	if err = writer.Rollback(); err != nil {
		t.Fatal(err)
	}
	if err := s.processing.queueConversions("doc", m.Blocks[6:], true); err != nil {
		t.Fatal(err)
	}
	for _, page := range []int{300, 250, 249, 251, 248, 252, 1} {
		_, b, _, ok := s.processing.claimForTest(t)
		if !ok || b.Page != page {
			t.Fatalf("want %d got %d", page, b.Page)
		}
	}
	put("b", "", 0, 3)
	put("b", "doc", 10, 2)
	if s.processing.focus.load().DocumentID != "" {
		t.Fatal("resurrected focus")
	}
}

func TestReadingFocusBookGap(t *testing.T) {
	f := readingFocus{DocumentID: "doc", Page: 250}
	m := &layoutManifest{ParsedPages: []int{1, 248, 252}}
	from, to, ok := f.bookBatch("doc", m, 500, []int{1, 250}, 1)
	if !ok || from != 249 || to != 251 {
		t.Fatal(from, to)
	}
	m.ParsedPages = append(m.ParsedPages, 249, 250, 251)
	if from, _, _ := f.bookBatch("doc", m, 500, nil, 1); from != 2 {
		t.Fatal(from)
	}
}

func TestOutOfOrderOCRDependencies(t *testing.T) {
	s, m := poolFixture(t, true, 1, 2, 3)
	p, err := s.Store.processing("doc")
	if err != nil {
		t.Fatal(err)
	}
	p.Phase, p.Status, p.LayoutRevision = "translating", "queued", "layout"
	p.Translating = &ProcessingStage{Status: "queued"}
	p.TranslationBlocks = []string{m.Blocks[0].ID, m.Blocks[1].ID}
	if err = s.Store.saveProcessing(p); err != nil {
		t.Fatal(err)
	}
	if err = s.processing.processTranslation(t.Context(), &p); err != nil || p.Status != "waiting" {
		t.Fatal(p, err)
	}
	s.processing.focus.update(readingFocus{focusLease: focusLease{SessionID: "a", Generation: 1, Seq: 1}, DocumentID: "doc", Page: 3})
	if err = s.processing.recoverDocumentConversions("doc"); err != nil {
		t.Fatal(err)
	}
	var claims []conversionClaim
	for _, page := range []int{1, 2, 3} {
		_, b, c, ok := s.processing.claimForTest(t)
		if !ok || b.Page != page {
			t.Fatal(page, b)
		}
		claims = append(claims, c)
	}
	for _, i := range []int{1, 2, 0} {
		c := claims[i]
		row := c.TranslationBlock
		row.Status, row.OCRText = "complete", "Text."
		if i == 0 {
			row.Status, row.OCRText = "failed", ""
		}
		if err = s.processing.finishConversion("doc", c, row); err != nil {
			t.Fatal(err)
		}
		p, err = s.Store.processing("doc")
		if err != nil || (i == 0 && p.Status != "queued") || (i != 0 && p.Status != "waiting") {
			t.Fatal(i, p, err)
		}
	}
}

func TestReadingFocusExpiry(t *testing.T) {
	var state focusState
	state.current.Store(&readingFocus{DocumentID: "doc", Page: 45, expires: time.Now().Add(-time.Second)})
	if state.load().DocumentID != "" {
		t.Fatal("expired lease")
	}
}

func TestConversionIndexBackfill(t *testing.T) {
	s, m := poolFixture(t, false, 250, 1)
	if _, err := s.Store.DB.Exec("UPDATE translations SET conversion_page=NULL,layout_order=NULL WHERE document_id='doc'"); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := s.processing.recoverDocumentConversions("doc"); err != nil {
			t.Fatal(err)
		}
	}
	for i, b := range m.Blocks {
		var page, pos int
		if err := s.Store.DB.QueryRow("SELECT conversion_page,layout_order FROM translations WHERE document_id='doc' AND block_id=?", b.ID).Scan(&page, &pos); err != nil || page != b.Page || pos != i {
			t.Fatal(page, pos, err)
		}
	}
}

type adaptiveRecognizer struct {
	*vision.Recognizer
	capacity atomic.Int32
	queries  atomic.Int32
}

func (r *adaptiveRecognizer) Slots() int {
	r.queries.Add(1)
	return int(r.capacity.Load())
}

func TestConversionPoolProbesOnlyAfterClaim(t *testing.T) {
	s, _, m := formulaFixture(t)
	s.manifests.invalidate("doc")
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	started := make(chan struct{}, len(m.Blocks))
	engine := &adaptiveRecognizer{Recognizer: vision.FromInference(func(ctx context.Context, _ string, _ []byte, _ func()) (string, error) {
		started <- struct{}{}
		<-ctx.Done()
		return "", ctx.Err()
	})}
	engine.capacity.Store(int32(len(m.Blocks)))
	s.processing.vision = engine
	finished := make(chan struct{})
	go func() { defer close(finished); s.processing.conversionWorker(ctx) }()
	defer func() { cancel(); <-finished }()
	// Filling the wake channel twice proves the worker finished an empty
	// scan, without relying on scheduling delays or the one-second ticker.
	for range 2 {
		select {
		case s.processing.conversionWake <- struct{}{}:
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	}
	if engine.queries.Load() != 0 {
		t.Fatal("empty queue triggered discovery")
	}
	if err := s.processing.queueConversions("doc", m.Blocks, false); err != nil {
		t.Fatal(err)
	}
	for range m.Blocks {
		select {
		case <-started:
		case <-ctx.Done():
			t.Fatal("dispatcher did not fill capacity before the first ready callback")
		}
	}
}

type blockingProbe struct {
	*vision.Recognizer
	entered  chan struct{}
	lifetime context.Context
	cancel   context.CancelFunc
}

func (r *blockingProbe) Slots() int {
	signalWork(r.entered)
	<-r.lifetime.Done()
	return 1
}

func (r *blockingProbe) Close() { r.cancel() }

func TestConversionPoolShutdownCancelsProbe(t *testing.T) {
	s, _ := poolFixture(t, false, 1)
	lifetime, cancel := context.WithCancel(t.Context())
	defer cancel()
	engine := &blockingProbe{
		Recognizer: vision.FromInference(func(ctx context.Context, _ string, _ []byte, _ func()) (string, error) {
			<-ctx.Done()
			return "", ctx.Err()
		}),
		entered: make(chan struct{}, 1), lifetime: lifetime, cancel: cancel,
	}
	s.processing.vision = engine
	stop := s.StartProcessingAsync(t.Context())
	defer func() { cancel(); stop() }()
	select {
	case <-engine.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("dispatcher did not request capacity")
	}
	done := make(chan struct{})
	go func() { stop(); close(done) }()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("shutdown waited for probe before closing engine")
	}
}

func TestConversionPoolDrainsOnDowngrade(t *testing.T) {
	s, _ := poolFixture(t, false, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13)
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	release := make(chan struct{}, vision.MaxSlots)
	started := make(chan string, 13)
	engine := &adaptiveRecognizer{}
	engine.Recognizer = vision.FromInference(func(ctx context.Context, _ string, crop []byte, ready func()) (string, error) {
		// The first ready notification publishes the engine's available capacity.
		engine.capacity.CompareAndSwap(0, vision.MaxSlots)
		ready()
		started <- string(crop)
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-release:
			return "x", nil
		}
	})
	s.processing.vision = engine
	finished := make(chan struct{})
	go func() { defer close(finished); s.processing.conversionWorker(ctx) }()
	defer func() { cancel(); <-finished }()
	for range vision.MaxSlots {
		select {
		case <-started:
		case <-ctx.Done():
			t.Fatal("startup did not fill slots")
		}
	}
	engine.capacity.Store(1)
	for range vision.MaxSlots {
		release <- struct{}{}
	}
	select {
	case <-ctx.Done():
		t.Fatal("dispatcher stalled after downgrade")
	case <-started:
		// The next job may start only after every previous result has committed.
		p, err := s.Store.processing("doc")
		if err != nil || p.ConversionsDone != vision.MaxSlots {
			t.Fatal(p, err)
		}
	}
}
