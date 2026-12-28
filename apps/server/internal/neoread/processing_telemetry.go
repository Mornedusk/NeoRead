package neoread

import (
	"math"
	"slices"
	"time"
)

// Store.processingWriteMu guards both committed counters and their clocks.
// Only the list endpoint projects these process-local clocks onto the wire.
type processingTelemetry struct {
	Layout      *stageTelemetry `json:"layout,omitempty"`
	Vision      *stageTelemetry `json:"vision,omitempty"`
	Translation *stageTelemetry `json:"translation,omitempty"`
	reparsing   bool
	updated     time.Time
}
type rateSample struct {
	ElapsedMs int64   `json:"elapsedMs"`
	Done      int     `json:"done"`
	Rate      float64 `json:"rate"`
}
type rateBucket struct {
	second int64
	count  int
}

type stageTelemetry struct {
	RunID          string       `json:"runId"`
	StartedAt      time.Time    `json:"startedAt"`
	ElapsedMs      int64        `json:"elapsedMs"`
	CurrentRate    float64      `json:"currentRate"`
	AverageRate    float64      `json:"averageRate"`
	PeakRate       float64      `json:"peakRate"`
	TotalFinalized bool         `json:"totalFinalized"`
	Samples        []rateSample `json:"samples"`
	finished       bool
	activeSince    time.Time
	elapsed        time.Duration
	completed      int
	// Six wall-clock buckets bound the throughput window even at high rates.
	window [6]rateBucket
}

func (s *Store) telemetryFor(doc string) *processingTelemetry {
	if s.telemetry == nil {
		s.telemetry = make(map[string]*processingTelemetry)
	}
	if s.telemetry[doc] == nil {
		// Retain recent completed documents. Never evict an active, paused or
		// between-batches run in order to make room for a different document.
		if len(s.telemetry) >= 128 {
			var oldest string
			for key, entry := range s.telemetry {
				if entry.finished() && (oldest == "" || entry.updated.Before(s.telemetry[oldest].updated)) {
					oldest = key
				}
			}
			if oldest != "" {
				delete(s.telemetry, oldest)
			}
		}
		s.telemetry[doc] = &processingTelemetry{}
	}
	s.telemetry[doc].updated = time.Now()
	return s.telemetry[doc]
}

func (t *processingTelemetry) finished() bool {
	if t.reparsing {
		return false
	}
	for _, stage := range []*stageTelemetry{t.Layout, t.Vision, t.Translation} {
		if stage != nil && !stage.finished {
			return false
		}
	}
	return true
}

func (t *stageTelemetry) project(now time.Time) *stageTelemetry {
	if t == nil {
		return nil
	}
	v := *t
	if !v.activeSince.IsZero() {
		v.elapsed += now.Sub(v.activeSince)
		v.CurrentRate = 0
		for _, b := range v.window {
			if age := now.Unix() - b.second; age >= 0 && age < 6 {
				v.CurrentRate += float64(b.count)
			}
		}
		v.CurrentRate /= min(6, max(1, v.elapsed.Seconds()))
	}
	v.ElapsedMs = v.elapsed.Milliseconds()
	v.AverageRate = float64(v.completed) / max(.001, v.elapsed.Seconds())
	return &v
}

func observe(slot **stageTelemetry, done int, running, finalized bool, now time.Time) {
	t := *slot
	if t == nil {
		if !running {
			return
		}
		*slot = &stageTelemetry{RunID: id(), StartedAt: now, activeSince: now, TotalFinalized: finalized, Samples: []rateSample{{Done: done}}}
		return
	}
	t.TotalFinalized = finalized
	last := t.Samples[len(t.Samples)-1]
	if t.activeSince.IsZero() {
		if !running {
			return
		}
		t.activeSince = now
		t.window = [6]rateBucket{}
		if done != last.Done {
			t.sample(rateSample{ElapsedMs: t.ElapsedMs, Done: done})
		}
		return
	}
	if done > last.Done {
		delta := done - last.Done
		t.completed += delta
		sec := now.Unix()
		b := &t.window[sec%6]
		if b.second != sec {
			b.second, b.count = sec, 0
		}
		b.count += delta
	}
	*t = *t.project(now)
	t.activeSince = now
	t.PeakRate = max(t.PeakRate, t.CurrentRate)
	if done != last.Done || !running && t.ElapsedMs != last.ElapsedMs {
		t.sample(rateSample{t.ElapsedMs, done, t.CurrentRate})
	}
	if !running {
		t.activeSince = time.Time{}
		t.CurrentRate = 0
	}
}

// Remove the least significant triangle, preserving endpoints and the newest
// 24 changes. Wide peaks and valleys survive compaction across the whole run.
func (t *stageTelemetry) sample(p rateSample) {
	t.Samples = append(t.Samples, p)
	if len(t.Samples) <= 96 {
		return
	}
	index, best := 1, math.Inf(1)
	for i := 1; i < len(t.Samples)-24; i++ {
		a, b, c := t.Samples[i-1], t.Samples[i], t.Samples[i+1]
		area := math.Abs(float64(c.ElapsedMs-a.ElapsedMs)*(b.Rate-a.Rate) - float64(b.ElapsedMs-a.ElapsedMs)*(c.Rate-a.Rate))
		// Prefer denser regions when the rates are collinear.
		area += float64(c.ElapsedMs-a.ElapsedMs) * 1e-9
		if area < best {
			index, best = i, area
		}
	}
	t.Samples = slices.Delete(t.Samples, index, index+1)
}

func (t *processingTelemetry) record(p Processing, now time.Time) {
	if t.reparsing {
		return
	}
	if c := p.Converting; c != nil || t.Vision != nil {
		finished := c == nil || c.Status == "complete"
		observe(&t.Vision, p.ConversionsDone, c != nil && c.Status == "running", finished, now)
		if t.Vision != nil {
			t.Vision.finished = finished
		}
	}
	if tr := p.Translating; tr != nil || t.Translation != nil {
		done := p.TranslationsDone
		// Explicit scopes contain only pending IDs at admission. The persisted
		// row still carries whole-document counts until the first scoped batch.
		if t.Translation == nil && len(p.TranslationBlocks) > 0 {
			done = 0
		}
		observe(&t.Translation, done, tr != nil && tr.Status == "running" && p.Status == "running", true, now)
		if t.Translation != nil {
			t.Translation.finished = tr != nil && tr.Status == "complete"
		}
	}
}

func (t *processingTelemetry) snapshot(now time.Time, sealed bool) processingTelemetry {
	v := processingTelemetry{Layout: t.Layout.project(now), Vision: t.Vision.project(now), Translation: t.Translation.project(now)}
	if v.Vision != nil {
		v.Vision.TotalFinalized = sealed
	}
	for _, stage := range []*stageTelemetry{v.Layout, v.Vision, v.Translation} {
		if stage != nil {
			stage.Samples = slices.Clone(stage.Samples)
		}
	}
	return v
}

func (s *Store) recordLayout(doc string, done int, running, finalized bool) {
	s.processingWriteMu.Lock()
	defer s.processingWriteMu.Unlock()
	t := s.telemetryFor(doc)
	observe(&t.Layout, done, running, finalized, time.Now())
	if t.Layout != nil {
		t.Layout.finished = !running && finalized
	}
}
