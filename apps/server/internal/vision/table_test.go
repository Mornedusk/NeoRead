package vision

import (
	"testing"
)

func TestTableMarkdownRequiresHeaderDelimiter(t *testing.T) {
	for response, want := range map[string]string{
		"| A | B |\n|---|:--:|\n| 1 | 2 |":                     "| A | B |\n|---|:--:|\n| 1 | 2 |\n",
		"```markdown\n| A |\n| --- |\n| x \\| y |\n```":        "| A |\n| --- |\n| x \\| y |\n",
		"| A |\n| --- |\n\n| B | C |\n| - | - |\n\n* p < 0.05": "| A |\n| --- |\n\n| B | C |\n| - | - |\n\n* p < 0.05\n",
		"| A | B | C |\n| - | - | - |\n| 1 || 3 |":             "| A | B | C |\n| - | - | - |\n| 1 || 3 |\n",
	} {
		if got, err := tableMarkdown(response); err != nil || got != want {
			t.Errorf("tableMarkdown(%q) = %q, %v; want %q", response, got, err, want)
		}
	}
	for _, invalid := range []string{
		"Table 1 shows results.",
		"| A | B |\n| 1 | 2 |",
		"| A | B |\n| --- |\n| 1 | 2 |",
		"| A |\n| --- |\n\n| B |\n| C |",
		"| A |",
		// Body rows wider or narrower than the header lose or pad values.
		"| A | B |\n| --- | --- |\n| 1 | 2 | 3 |",
		"| A | B |\n| --- | --- |\n| 1 |",
		"| A |\n| --- |\n\n| B | C |\n| - | - |\n| 1 |",
		"| A |\n| --- |\n```\ncode\n```",
	} {
		if _, err := tableMarkdown(invalid); err == nil {
			t.Errorf("accepted %q", invalid)
		}
	}
}

// A captioned table owns two rows: its caption text and its conversion. Each
// is written by its own queue, so neither can overwrite the other.
func TestPaddleVLTableNormalization(t *testing.T) {
	raw := `<table><thead><tr><th rowspan="2">A | B</th><th colspan="2">C</th></tr><tr><td>D</td><td>E</td></tr></thead>
 <tbody><tr><td><b>a</b><br>b</td><td>1 &amp; 2</td></tr></tbody></table>`
	want := "| A \\| B | C |  |\n| --- | --- | --- |\n|  | D | E |\n| a b | 1 & 2 |  |\n"
	if got, err := normalizeTable(raw); err != nil || got != want {
		t.Fatalf("%q %v", got, err)
	}
	if got, err := normalizeTable("```markdown\n" + tableResult + "```"); err != nil || got != tableResult {
		t.Fatal(got, err)
	}
	for _, raw := range []string{"<table></table>", "<table><tr><td colspan=9000000000>x</td></tr></table>"} {
		if _, err := normalizeTable(raw); err == nil {
			t.Fatal(raw)
		}
	}
}

func TestPaddleVLTableOTSL(t *testing.T) {
	raw := "<fcel>A<fcel>B<lcel><nl><ucel><fcel>C | D<ecel><nl>"
	if got, err := normalizeTable(raw); err != nil || got != "| A | B |  |\n| --- | --- | --- |\n|  | C \\| D |  |\n" {
		t.Fatal(got, err)
	}
	if _, err := normalizeTable("<fcel>x<fcel>y<nl><fcel>partial<nl>"); err == nil {
		t.Fatal("accepted short row")
	}
}

const tableResult = "| A |\n| --- |\n| 1 |\n"
