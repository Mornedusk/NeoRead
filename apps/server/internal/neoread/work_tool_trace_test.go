package neoread

import (
	"encoding/json"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestWorkToolTracePrivacyAndCancellation(t *testing.T) {
	trace := &WorkToolTrace{Engine: "cli"}
	trace.Request = trace.jsonPreview(json.RawMessage(`{"command":"DEMO=do-not-copy echo ok","nested":{"apiKey":"secret-fixture","headers":{"Authorization":"Bearer also-hidden"}}}`))
	trace.Output = trace.preview("\x1b[31mBearer private-auth\x1b[0m\n" + strings.Repeat("稿", 4000))
	data := jsonText(trace)
	if !trace.Truncated || !utf8.ValidString(trace.Output) || len(trace.Output) > workTracePreviewBytes || !strings.Contains(data, "echo ok") {
		t.Fatal(data)
	}
	for _, secret := range []string{"do-not-copy", "secret-fixture", "also-hidden", "private-auth"} {
		if strings.Contains(data, secret) {
			t.Fatalf("trace retained a credential: %s", secret)
		}
	}
	chat := &chatInput{}
	if err := chat.recordTool(ToolActivity{ID: "one", Kind: "tool", Tool: "bash", Title: "bash", Status: "running", Work: trace}); err != nil {
		t.Fatal(err)
	}
	if err := chat.recordTool(ToolActivity{ID: "two", Kind: "tool", Tool: "read", Title: "read", Status: "completed", Work: &WorkToolTrace{Engine: "cli"}}); err != nil {
		t.Fatal(err)
	}
	chat.settleTools("cancelled")
	if err := chat.recordTool(ToolActivity{ID: "one", Title: "bash", Status: "running", Work: &WorkToolTrace{Engine: "cli", Output: "late"}}); err != nil {
		t.Fatal(err)
	}
	got := chat.toolSnapshot()
	if len(got) != 2 || got[0].Status != "cancelled" || got[0].Work.Output != trace.Output || got[1].Status != "completed" {
		t.Fatal(jsonText(got))
	}
}
