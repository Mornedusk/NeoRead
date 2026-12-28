package neoread

import "sync"

// A waiter owns a reference before it blocks. The last unlock removes the
// entry, including for requests naming missing or deleted documents.
type documentLocks struct {
	mu      sync.Mutex
	entries map[string]*documentLock
}
type documentLock struct {
	sync.Mutex
	users int
}

func (l *documentLocks) lock(doc string) func()    { return l.acquire(doc, true) }
func (l *documentLocks) tryLock(doc string) func() { return l.acquire(doc, false) }

func (l *documentLocks) acquire(doc string, wait bool) func() {
	l.mu.Lock()
	if l.entries == nil {
		l.entries = make(map[string]*documentLock)
	}
	entry := l.entries[doc]
	if entry == nil {
		entry = &documentLock{}
		l.entries[doc] = entry
	}
	if !wait && entry.users > 0 {
		l.mu.Unlock()
		return nil
	}
	entry.users++
	l.mu.Unlock()
	entry.Lock()
	return func() {
		entry.Unlock()
		l.mu.Lock()
		entry.users--
		if entry.users == 0 {
			delete(l.entries, doc)
		}
		l.mu.Unlock()
	}
}
