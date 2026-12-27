package neoread

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

// Re-execute this test binary across the same NDJSON boundary as Node.
func testLayoutJobs(run func([]string)) {
	if !slices.Contains(os.Args, "--resident") {
		os.Exit(51)
	}
	decoder := json.NewDecoder(os.Stdin)
	for {
		var req layoutRequest
		if err := decoder.Decode(&req); err != nil {
			if err == io.EOF {
				os.Exit(0)
			}
			os.Exit(52)
		}
		run(req.Args)
		fmt.Printf(`{"event":"result","id":%q}`+"\n", req.ID)
	}
}

func TestResidentLayoutLifecycle(t *testing.T) {
	s := testServer(t)
	setOCRChild(t, "resident")
	run := func() {
		t.Helper()
		if err := s.runLayout(t.Context(), Document{ID: "doc"}, filepath.Join(s.Store.Root, "work"), 0, 0, nil); err != nil {
			t.Fatal(err)
		}
	}
	run()
	p := s.layoutWorkers.idle
	if p == nil {
		t.Fatal("worker not retained")
	}
	run()
	if s.layoutWorkers.idle != p {
		t.Fatal("session not reused")
	}
	s.layoutWorkers.timer.Reset(time.Millisecond)
	select {
	case <-p.done:
	case <-time.After(5 * time.Second):
		t.Fatal("idle process was not reaped")
	}
	run()
	next := s.layoutWorkers.idle
	if next == nil || next == p {
		t.Fatal("expired worker reused")
	}
	s.Close()
	select {
	case <-next.done:
	default:
		t.Fatal("worker survived server close")
	}
	if err := s.runLayout(context.Background(), Document{ID: "doc"}, filepath.Join(s.Store.Root, "work"), 0, 0, nil); err == nil {
		t.Fatal("started a worker after close")
	}
}

func TestResidentLayoutRejectsMissingOrWrongResult(t *testing.T) {
	for _, mode := range []string{"wrong-id", "early-exit"} {
		t.Run(mode, func(t *testing.T) {
			s := testServer(t)
			setOCRChild(t, mode)
			if err := s.runLayout(t.Context(), Document{ID: "doc"}, filepath.Join(s.Store.Root, "work"), 0, 0, nil); err == nil || s.layoutWorkers.idle != nil {
				t.Fatal("accepted incomplete job")
			}
		})
	}
}

func TestResidentLayoutShutdownInterruptsActiveJob(t *testing.T) {
	s := testServer(t)
	setOCRChild(t, "heartbeat")
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	started := make(chan struct{}, 1)
	done := make(chan error, 1)
	go func() {
		config := layoutConfig{node: os.Getenv("NEOREAD_NODE"), worker: os.Getenv("NEOREAD_PROCESSOR"), provider: "auto", engine: "none"}
		_, _, err := s.layoutJob(ctx, config, "run", "doc", []string{}, &layoutStderr{}, func(event layoutDiagnostic) error {
			select {
			case started <- struct{}{}:
			default:
			}
			return nil
		})
		done <- err
	}()
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("job did not start")
	}
	s.Close()
	select {
	case err := <-done:
		if err == nil {
			t.Fatal("interrupted job succeeded")
		}
	case <-ctx.Done():
		t.Fatal("job did not stop")
	}
}
