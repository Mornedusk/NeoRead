package neoread

import (
	"context"
	"encoding/json"
	"errors"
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
	setLayoutChild(t, "resident")
	run := func() {
		t.Helper()
		if err := s.processing.runLayout(t.Context(), Document{ID: "doc"}, filepath.Join(s.Store.Root, "work"), 0, 0, nil); err != nil {
			t.Fatal(err)
		}
	}
	run()
	p := s.processing.layoutWorkers.idle
	if p == nil {
		t.Fatal("worker not retained")
	}
	run()
	if s.processing.layoutWorkers.idle != p {
		t.Fatal("session not reused")
	}
	s.processing.layoutWorkers.timer.Reset(time.Millisecond)
	select {
	case <-p.done:
	case <-time.After(5 * time.Second):
		t.Fatal("idle process was not reaped")
	}
	run()
	next := s.processing.layoutWorkers.idle
	if next == nil || next == p {
		t.Fatal("expired worker reused")
	}
	s.Close()
	select {
	case <-next.done:
	default:
		t.Fatal("worker survived server close")
	}
	if err := s.processing.runLayout(context.Background(), Document{ID: "doc"}, filepath.Join(s.Store.Root, "work"), 0, 0, nil); err == nil {
		t.Fatal("started a worker after close")
	}
}

func TestResidentLayoutRejectsMissingOrWrongResult(t *testing.T) {
	for _, mode := range []string{"wrong-id", "early-exit"} {
		t.Run(mode, func(t *testing.T) {
			s := testServer(t)
			setLayoutChild(t, mode)
			if err := s.processing.runLayout(t.Context(), Document{ID: "doc"}, filepath.Join(s.Store.Root, "work"), 0, 0, nil); err == nil || s.processing.layoutWorkers.idle != nil {
				t.Fatal("accepted incomplete job")
			}
		})
	}
}

func TestResidentLayoutShutdownInterruptsActiveJob(t *testing.T) {
	s := testServer(t)
	setLayoutChild(t, "heartbeat")
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	started := make(chan struct{}, 1)
	done := make(chan error, 1)
	go func() {
		config := layoutConfig{node: os.Getenv("NEOREAD_NODE"), worker: os.Getenv("NEOREAD_PROCESSOR"), provider: "auto"}
		_, _, err := s.processing.layoutJob(ctx, config, "run", "doc", []string{}, &layoutStderr{}, func(event layoutDiagnostic) error {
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

func init() {
	if os.Getenv("NEOREAD_LAYOUT_CHILD") == "" {
		return
	}
	testLayoutJobs(func(args []string) {
		switch os.Getenv("NEOREAD_LAYOUT_CHILD") {
		case "resident":
			return
		case "wrong-id":
			fmt.Println(`{"event":"result","id":"wrong"}`)
			return
		case "early-exit":
			os.Exit(0)
		case "heartbeat":
			for page := 1; page <= 7; page++ {
				fmt.Printf("{\"event\":\"page\",\"page\":%d,\"total\":7}\n", page)
				time.Sleep(200 * time.Millisecond)
			}
			return
		case "stall":
			time.Sleep(4 * time.Second)
		}
	})
}

func setLayoutChild(t *testing.T, mode string) {
	t.Helper()
	bin, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("NEOREAD_NODE", bin)
	t.Setenv("NEOREAD_PROCESSOR", filepath.Join(t.TempDir(), "test-worker"))
	t.Setenv("NEOREAD_LAYOUT_CHILD", mode)
}

func TestLayoutTimeoutTracksInactivity(t *testing.T) {
	for _, test := range []struct {
		mode string
		want error
	}{{"heartbeat", nil}, {"stall", errLayoutIdle}} {
		t.Run(test.mode, func(t *testing.T) {
			s, _ := processingFixture(t)
			setLayoutChild(t, test.mode)
			d, err := s.Store.Document("doc")
			if err != nil {
				t.Fatal(err)
			}
			err = s.processing.runLayoutWithIdleTimeout(context.Background(), d, filepath.Join(s.Store.Root, "work"), 0, 0, nil, time.Second)
			if !errors.Is(err, test.want) {
				t.Fatalf("got %v, want %v", err, test.want)
			}
		})
	}
}
