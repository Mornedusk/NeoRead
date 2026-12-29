package neoread

import (
	"os"
	"path/filepath"
	"testing"
)

func TestMain(m *testing.M) {
	if os.Getenv("NEOREAD_CORPUS_TEST_CHILD") == "1" {
		runMissingPageCorpusProcess()
		os.Exit(0)
	}
	// Fresh test libraries discover installed CLIs. Never persist their
	// authorizations in the user's actual per-machine directory.
	dir, err := os.MkdirTemp("", "neoread-test-bindings-*")
	if err != nil {
		panic(err)
	}
	defer os.RemoveAll(dir)
	if err := os.Setenv("NEOREAD_HARNESS_DIR", dir); err != nil {
		panic(err)
	}
	if err := os.Setenv("NEOREAD_ENGINE_DIR", filepath.Join(dir, "engine")); err != nil {
		panic(err)
	}
	m.Run()
}
