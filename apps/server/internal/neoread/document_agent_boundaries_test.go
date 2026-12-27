package neoread

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func TestDocumentReadReturnsAllRequestedNeighbors(t *testing.T) {
	s, _ := processingFixture(t)
	text := strings.Repeat("原始中文段落", 1200)
	writeCorpusPDF(t, s, "doc", []string{text})
	corpus, err := s.processing.documentCorpus(t.Context(), "doc", nil)
	if err != nil {
		t.Fatal(err)
	}
	a := &documentAgent{server: s.chat, corpus: corpus, ctx: t.Context(), ID: id()}
	target := corpus.Passages[4].ID
	raw, err := a.call(t.Context(), "read_passage", json.RawMessage(fmt.Sprintf(`{"blockId":%q,"before":3,"after":3}`, target)))
	if err != nil || len(raw) <= 12<<10 || !strings.Contains(string(raw), target) {
		t.Fatalf("target or full neighbors lost: %s %v", raw, err)
	}
	var returned struct {
		Items []documentEvidence `json:"items"`
	}
	json.Unmarshal(raw, &returned)
	if len(returned.Items) != len(a.Evidence) || len(returned.Items) != 7 {
		t.Fatal("unreturned passage entered evidence ledger")
	}
}
