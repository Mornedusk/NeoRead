package neoread

import (
	"strings"
	"testing"
)

func TestParagraphProtocol(t *testing.T) {
	p := translationParagraph{BlockID: "p1-b1", Source: "Methods.", Kind: "title"}
	prompt := translationPrompt(Document{Title: "Test"}, layoutManifest{}, translationBatch{Paragraphs: []translationParagraph{p}}, "")
	for _, word := range []string{"JSONL", "合句", "否定", "因果", "变量大小写", "protected", "reasonCode", `"kind":"title"`} {
		if !strings.Contains(prompt, word) {
			t.Fatal(word, prompt)
		}
	}
	for _, line := range []string{
		`{"blockId":"p1-b1","target":"甲","target":"乙"}`,
		`{"blockId":"p1-b1","blockId":"p1-b1","target":"甲"}`,
		`{"blockId":"p1-b1","target":null}`,
		`{"blockId":"p1-b1","source":"Methods.","target":"甲"}`,
		`{"blockId":"p1-b1","sentences":[]}`,
		`{"blockId":"p1-b1","target":" "}`,
		`{"blockId":"p1-b1","target":"$\frac{a}{b}$"}`,
		`{"blockId":"p1-b1","target":"$\theta$"}`,
		`{"blockId":"p1-b1","target":"$\beta$"}`,
		`{"blockId":"p1-b1","target":"甲"}{}`,
		`{"blockId":"p1-b1","target":"no \\escape except math \n \wrong"}`,
	} {
		d := newTranslationJSONL(translationBatch{Paragraphs: []translationParagraph{p}})
		if d.line(line) != nil {
			t.Error(line)
		}
	}
}
func TestProtectedLiterals(t *testing.T) {
	source := "See $x_1$ and \\(x_1\\) or `a+b` at https://x.com/3. $x_1$"
	p := prepareBlock(translationParagraph{Source: source}, "⟦NRtest:", 2, nil)
	if len(p.Protected) != 5 {
		t.Fatal(p)
	}
	target := strings.Replace(p.Source, "See", "见", 1)
	if got, issue := validateTarget(p, target); got != strings.Replace(source, "See", "见", 1) || issue.code != "" {
		t.Fatal(got, issue)
	}
	for _, bad := range []string{target + p.Protected[0].Token, target + p.prefix + "1:1⟧", strings.Replace(target, p.Protected[0].Token, "", 1), target + "⟦NRforeign⟧"} {
		if _, issue := validateTarget(p, bad); issue.code != "protected_mismatch" {
			t.Error(bad, issue)
		}
	}
}
func TestTargetQuality(t *testing.T) {
	const garbled = "Let 𝑇 be a set of transactions that depend on directly or tran- 𝑖 𝑡 𝑖 sitively, where for all 𝑡 in 𝑇 , there exists a path from 𝑖 𝑡 to in 𝑖 𝑡 𝑀𝑉 𝑆𝐺 ( 𝑠, ≪) through any types of edges, wr , rw , and ww . We refer to 𝑇 as the followers of 𝑡 𝑖."
	for _, c := range []struct{ src, dst, code string }{
		{garbled, "令 $T$ 为直接或间接依赖该事务的事务集合。我们将其称为后继。", ""},
		{"Greek α and β", "希腊变量 $\\alpha$ 与 $\\beta$。", ""},
		{"$5 and $10", "$5 和 $10", ""},
		{"See [1, 2] for 10 kg and 10 kg", "参见［１，２］，10kg 和 １０ kg。", ""},
		{"See [1, 2]", "参见 [1,3]", "citation_mismatch"},
		{"−5% and −5%", "-5%", "number_mismatch"},
		{"10 kg", "10 mg", "number_mismatch"},
		{"x", "$x", "invalid_math"}, {"x", "$x_{a$", "invalid_math"}, {"x", "\\(x", "invalid_math"},
		{garbled, garbled, "incomplete_target"}, {garbled, "过短", "incomplete_target"},
		{garbled, strings.Repeat("这是一段为了验证输出出现整段异常重复而专门构造的测试文本。", 3), "repeated_target"},
	} {
		p := prepareBlock(translationParagraph{Source: c.src}, "⟦NRtest:", 0, nil)
		if _, issue := validateTarget(p, c.dst); issue.code != c.code {
			t.Errorf("%s: %+v", c.dst, issue)
		}
	}
}
