package neoread

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestChatKeepsLongSourceWithoutRepeatingIt(t *testing.T) {

	s := testServer(t)
	if _, err := s.Store.DB.Exec("INSERT INTO documents(id,type,title,author,size,created_at,last_opened_at) VALUES('doc','pdf','test','',1,?,?)", now(), now()); err != nil {
		t.Fatal(err)
	}
	source := strings.Repeat("中文长资料。", 1800) + "独有原文事实：维修费用471元。"
	for _, m := range []Message{{Role: "user", Content: "费用？", Context: source}, {Role: "assistant", Content: "471元"}, {Role: "user", Content: "再次核对", Context: source}, {Role: "assistant", Content: "471元"}} {
		m.DocumentID = "doc"
		if err := s.Store.saveMessage(m); err != nil {
			t.Fatal(err)
		}
	}
	captured := ""
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Messages []struct {
				Content string `json:"content"`
			} `json:"messages"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			t.Error(err)
		}
		captured = req.Messages[1].Content
		writeTestReply(w, "471元")
	}))
	defer api.Close()
	configureTranslationTest(t, s, api.URL)
	r := request(t, s, "POST", "/api/documents/doc/chat", strings.NewReader(`{"provider":"codex","prompt":"根据原始依据确认费用","context":""}`))
	if !strings.Contains(r.Body.String(), "event: done") {
		t.Fatal(r.Body.String())
	}
	if n := strings.Count(captured, "独有原文事实：维修费用471元。"); n != 1 {
		t.Errorf("original source fact occurs %d times, want once", n)
	}
	if strings.Contains(captured, "�") {
		t.Error("history damaged UTF-8")
	}
	if !strings.Contains(captured, "再次核对") {
		t.Error("source budget dropped the user question")
	}
}

func TestChatHistoryKeepsQuestionAnswerBoundaries(t *testing.T) {
	source := strings.Repeat("完整中文证据。", 6000)
	messages := []Message{{Role: "assistant", Content: "不应出现的孤立回答"}, {Role: "user", Content: "需要保留的问题", Context: source}, {Role: "assistant", Content: strings.Repeat("很长的中文回答。", 6000)}}
	chat := &chatInput{DocumentID: "doc", Title: "title", Question: "本轮问题", CurrentText: source, History: messages}
	prompt := chat.prompt(chatInstructions)
	if strings.Contains(prompt, "不应出现的孤立回答") {
		t.Fatal("included an orphan answer")
	}
	if !strings.Contains(prompt, "需要保留的问题") || strings.Contains(prompt, "历史回答已截短") {
		t.Fatal("history was truncated or lost its paired question")
	}
	if len(chat.Sources) != 1 || chat.Sources[0].Text != source {
		t.Fatal("source was truncated or duplicated")
	}
	if strings.Contains(prompt, "�") {
		t.Fatal("damaged UTF-8")
	}
}

func TestChatHistorySourcesRemainCompleteBeyondOldBudget(t *testing.T) {
	old := strings.Repeat("旧", 50000)
	recent := strings.Repeat("近", 50000)
	current := strings.Repeat("今", 50000)
	chat := &chatInput{Question: "第三问", CurrentText: current, History: []Message{{Role: "user", Content: "第一问", Context: old}, {Role: "assistant", Content: "答一"}, {Role: "user", Content: "第二问", Context: recent}}}
	prompt := chat.prompt(chatInstructions)
	if len(chat.Sources) != 3 || !strings.Contains(prompt, old) || !strings.Contains(prompt, recent) || !strings.Contains(prompt, current) || strings.Contains(prompt, `"sourceOmitted":true`) {
		t.Fatal("history evidence was omitted")
	}
}

func TestChatSummaryIsSeparateFromExplicitSources(t *testing.T) {
	source := "手动引用的完整原文"
	chat := &chatInput{DocumentID: "doc", Title: "文章", Summary: "已有摘要", Question: "继续解释", CurrentText: source, History: []Message{{Role: "user", Content: "上一问", Context: source}}}
	prompt := chat.prompt(chatInstructions)
	if strings.Count(prompt, source) != 1 || len(chat.Sources) != 2 || chat.CurrentSource == chat.SummarySource {
		t.Fatalf("sources not deduplicated/separated: %s", prompt)
	}

	empty := &chatInput{DocumentID: "doc", Title: "文章", Question: "一般问题"}
	_ = empty.prompt(chatInstructions)
	if len(empty.Sources) != 0 || empty.CurrentSource != "" || empty.SummarySource != "" {
		t.Fatalf("invented sources: %+v", empty)
	}
}
