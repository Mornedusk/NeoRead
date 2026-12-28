package neoread

import "sync"

// Small bursts go straight to the receiver. Overflow is bounded by distinct
// document blocks, with one in-flight send and FIFO order across block IDs.
type translationQueue struct {
	ch        chan TranslationBlock
	done      chan struct{}
	mu        sync.Mutex
	writeMu   sync.Mutex // serializes frame admission and I/O with retirement, independently of delivery
	buffering bool
	pending   map[string]TranslationBlock
	order     []string
}

func newTranslationQueue() *translationQueue {
	return &translationQueue{ch: make(chan TranslationBlock, 64), done: make(chan struct{})}
}
func (q *translationQueue) push(item TranslationBlock) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.pending == nil {
		if !q.buffering {
			select {
			case q.ch <- item:
				return
			default:
			}
		}
		q.pending = make(map[string]TranslationBlock)
		if !q.buffering {
			go q.drain()
		}
	}
	if _, ok := q.pending[item.BlockID]; !ok {
		q.order = append(q.order, item.BlockID)
	}
	q.pending[item.BlockID] = item
}

// Collapse writes overlapping the snapshot before sending any deltas.
func (q *translationQueue) resume() {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.buffering = false
	if q.pending != nil {
		go q.drain()
	}
}
func (q *translationQueue) drain() {
	q.mu.Lock()
	defer q.mu.Unlock()
	for len(q.order) > 0 {
		id := q.order[0]
		q.order = q.order[1:]
		item := q.pending[id]
		delete(q.pending, id)
		q.mu.Unlock()
		select {
		case q.ch <- item:
		case <-q.done:
			q.mu.Lock()
			close(q.ch)
			return
		}
		q.mu.Lock()
	}
	q.pending = nil
	q.order = nil
	select {
	case <-q.done:
		close(q.ch)
	default:
	}
}

func (q *translationQueue) stopped() bool {
	select {
	case <-q.done:
		return true
	default:
		return false
	}
}

// The feed serializes stop with push. Only the active sender closes ch.
func (q *translationQueue) stop() {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.stopped() {
		return
	}
	close(q.done)
	if q.pending == nil || q.buffering {
		q.pending = nil
		close(q.ch)
	}
}
