package vision

import (
	"context"
	"strings"
	"testing"
)

func TestOCRMath(t *testing.T) {
	formula := `\[\begin{aligned}x&=\frac{1}{2}~~~~y&=3\\z&=4~~~~w&=5\end{aligned}\]`
	for _, raw := range []string{formula, "  ~~~~latex\n" + formula + "\n~~~~~"} {
		if got, err := normalizeFormula(raw, ""); err != nil || !strings.Contains(got, "~~~~") {
			t.Fatal(got, err)
		}
	}
	for _, raw := range []string{"~~~latex\n" + formula + "\n```", formula + "\n  ~~~", "~~~~\n" + formula + "\n~~~"} {
		if _, err := normalizeFormula(raw, ""); err == nil {
			t.Fatal(raw)
		}
	}
	for raw, valid := range map[string]bool{
		`(2.19) Let \(x_{ij}\in\mathbb{R}^3\) and \[\frac{a}{b}\] (2.25).`: true,
		"Cost $10 or $20. `\\(`\r\n$x$":                                    true, `\\( and \$5`: true,
		"Example\n```go\n\\(\n```": true,
		`\(x`:                      false, `\[x\)`: false, `$x`: false, "bad\x00": false, "a�": false,
	} {
		r := FromInference(func(context.Context, string, []byte, func()) (string, error) { return raw, nil })
		got, err := r.RecognizeText(t.Context(), nil, nil)
		if valid && (err != nil || strings.Contains(got, "\r")) || !valid && (err == nil || ErrorCode(err) != "invalid_format" || got != "") {
			t.Errorf("%q: %q %v", raw, got, err)
		}
	}
}

func TestOCRMarkdownBoundaries(t *testing.T) {
	for _, s := range []string{
		"$x +\ny$",
		`$x$$y$`,
		`$50`,
		`$1 + 2$,`,
		`$1 + 2$, then $3.50$!`,
		`Pay $10 or $20 for $x$.`,
		`$$1 + 2$$ and \(a\)`,
		"~~~ go title\n$broken\n~~~~\ntext",
	} {
		if !balancedOCR(s) {
			t.Errorf("rejected %q", s)
		}
	}
	for _, s := range []string{`$x + 2`, "~~~ go title\nx", "```go title\nx\n``` extra"} {
		if balancedOCR(s) {
			t.Errorf("accepted %q", s)
		}
	}
	if got := unfenceOCR("~~~ go title\nx\n~~~~"); got != "x" {
		t.Fatal(got)
	}
	if _, err := normalizeFormula("x\n~~~ go title", ""); err == nil {
		t.Fatal("accepted residual info string")
	}
}
