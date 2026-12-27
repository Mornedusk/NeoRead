package neoread

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// A batch import parses two papers at once on ordinary machines, one on small ones.
func TestPaperParsingRunsTwoDocumentsConcurrently(t *testing.T) {
	if lanes := processingLanes(8 << 30); len(lanes) != 2 {
		t.Fatalf("8 GB machine lanes: %v", lanes)
	}
	dir := t.TempDir()
	running, overlap := filepath.Join(dir, "running"), filepath.Join(dir, "overlap")
	if err := os.Mkdir(running, 0700); err != nil {
		t.Fatal(err)
	}
	// Each parse waits up to 3 s for a peer; serial workers never see one.
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("NEOREAD_NODE", executable)
	t.Setenv("NEOREAD_PROCESSOR", "fake-batch-layout")
	t.Setenv("FAKE_RUNNING", running)
	t.Setenv("FAKE_OVERLAP", overlap)
	s := testServer(t)
	s.Token = "test-secret"
	docs := []Document{paperDoc(t, s, testPDF(2)), paperDoc(t, s, testPDF(3))}
	ctx, cancel := context.WithCancel(context.Background())
	stop := s.StartProcessing(ctx)
	defer stop()
	defer cancel()
	deadline := time.Now().Add(20 * time.Second)
	for {
		done := 0
		for _, d := range docs {
			if p, err := s.Store.processing(d.ID); err == nil && p.Status == "failed" {
				done++
			}
		}
		if done == len(docs) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("parses did not finish")
		}
		time.Sleep(100 * time.Millisecond)
	}
	if raw, _ := os.ReadFile(overlap); len(raw) == 0 {
		t.Fatal("papers parsed one at a time")
	}
}

func init() {
	running := os.Getenv("FAKE_RUNNING")
	if running == "" {
		return
	}
	testLayoutJobs(func([]string) {
		path := filepath.Join(running, fmt.Sprint(os.Getpid()))
		_ = os.WriteFile(path, nil, 0600)
		for range 30 {
			if files, _ := os.ReadDir(running); len(files) >= 2 {
				_ = os.WriteFile(os.Getenv("FAKE_OVERLAP"), []byte("overlap"), 0600)
				break
			}
			time.Sleep(100 * time.Millisecond)
		}
		time.Sleep(300 * time.Millisecond)
		_ = os.Remove(path)
		os.Exit(1)
	})
}
