package neoread

import (
	"testing"
)

func TestDocumentContextSources(t *testing.T) {
	for _, tc := range []struct {
		reported, manual, want int
		source                 string
	}{
		{872000, 0, 872000, "pi_models"}, {872000, 32768, 32768, "manual_cap+pi_models"}, {16384, 65536, 16384, "pi_models"}, {0, 32768, 32768, "manual"}, {0, 0, 65536, "fallback_estimate"},
	} {
		n, source := resolveDocumentContext(tc.reported, tc.manual, "pi_models")
		if n != tc.want || source != tc.source {
			t.Fatal(tc, n, source)
		}
	}
	_, a := originalDocumentFixture(t)
	if err := a.prepareReading(t.Context(), AIInput{Prompt: "question"}); err != nil {
		t.Fatal(err)
	}
	a.updateContextWindow(872000, 0, "pi_models")
	if a.contextTokens != 872000 || a.sourceTokens < 600000 {
		t.Fatal("config ignored", a.contextTokens, a.sourceTokens)
	}
	a.updateContextWindow(256000, 12000, "pi_runtime")
	if a.contextTokens != 256000 || a.runtimeUsedTokens != 12000 || a.contextSource != "pi_runtime" {
		t.Fatal("runtime window ignored")
	}
}
