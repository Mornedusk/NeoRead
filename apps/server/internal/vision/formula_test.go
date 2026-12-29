package vision

import (
	"bytes"
	"context"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"log/slog"
	"strings"
	"testing"
)

func TestFormulaMarkdownRequiresFormulaOnlyResponse(t *testing.T) {
	for _, valid := range []string{"$$\nx=1\n$$", "$$x=1$$\n\n$$y=2$$"} {
		if _, err := normalizeFormula(valid, ""); err != nil {
			t.Fatal(err)
		}
	}
	for _, invalid := range []string{"只有解释", "$$ $$", "$$x$$\n$$ $$", "解释：$$x$$", "$$x$$\n解释", "```latex\n$x$"} {
		if _, err := normalizeFormula(invalid, ""); err == nil {
			t.Fatalf("accepted %q", invalid)
		}
	}
}
func TestFormulaMarkdownKeepsOneValidatedEquationNumber(t *testing.T) {
	for response, want := range map[string]string{
		`$$N_x + q_x = 0 \tag*{(7.1)}$$`:    "$$\nN_x + q_x = 0\n\\tag*{(7.1)}\n$$\n",
		"$$\na\n$$\n\n$$\nb\n\\tag{B5}\n$$": "$$\na\n$$\n\n$$\nb\n\\tag*{(B5)}\n$$\n",
		`$$x \tag*{\text{[iii]}}$$`:         "$$\nx\n\\tag*{[iii]}\n$$\n",
		`$$x \tag*{\{4\}}$$`:                "$$\nx\n\\tag*{\\{4\\}}\n$$\n",
		`$$x \tag*{（II.3′）}$$`:              "$$\nx\n\\tag*{（II.3′）}\n$$\n",
		`$$x \tag*{where}$$`:                "$$\nx\n$$\n",
		`$$x \tag*{(3.1]}$$`:                "$$\nx\n$$\n",
		`$$x \tag*{(1)} = y \tag*{(2)}$$`:   "$$\nx  = y\n\\tag*{(1)}\n$$\n",
		`$$x = y$$`:                         "$$\nx = y\n$$\n",
	} {
		got, err := normalizeFormula(response, "")
		if err != nil || got != want {
			t.Errorf("normalizeFormula(%q) = %q, %v; want %q", response, got, err, want)
		}
	}
	if _, err := normalizeFormula(`$\tag*{(1)}$`, ""); err == nil {
		t.Fatal("accepted a block holding only its number")
	}
}
func TestPaddleVLFormulaNormalization(t *testing.T) {
	for _, raw := range []string{"x=1", "\\(x=1\\)", "\\[x=1\\]", "$$\nx=1\n$$", "```latex\nx=1\n```"} {
		if got, err := normalizeFormula(raw, ""); err != nil || got != "$$\nx=1\n$$\n" {
			t.Fatal(raw, got, err)
		}
	}
	if got, err := normalizeFormula("x=1 \\tag*{(5)}", ""); err != nil || got != "$$\nx=1\n\\tag*{(5)}\n$$\n" {
		t.Fatal(got, err)
	}
	for _, raw := range []string{"", "$$x", "x$$", "```latex\nx"} {
		if _, err := normalizeFormula(raw, ""); err == nil {
			t.Fatal(raw)
		}
	}
}

func TestFormulaKeepsOneEquationNumber(t *testing.T) {
	for _, tc := range []struct{ raw, source, want string }{
		{`\[x=1 \tag{1}\]`, "x=1 (1)", "(1)"},
		{`\(x=1 \tag*{(7.1)}\)`, "", "(7.1)"},
		{`x=1 \tag{[3]}`, "", "[3]"},
		{`x=1 \qquad(B5)`, "", "(B5)"},
		{`\[x=1\] (7.1)`, "", "(7.1)"},
		{`$$x=1 [3]$$`, "", "[3]"},
		{`x=1`, "x = 1  ( B5 )", "(B5)"},
		{`x=1`, "(7.1)", "(7.1)"},
		{`x=1 \tag{1} (1)`, "x = 1  (1)", "(1)"},
	} {
		got, err := normalizeFormula(tc.raw, tc.source)
		if err != nil || got != "$$\nx=1\n\\tag*{"+tc.want+"}\n$$\n" {
			t.Errorf("%q -> %q %v", tc.raw, got, err)
		}
	}
	for _, s := range []string{"f(1)", "x = (1)", "x^{3}", "f(x) + (2)"} {
		got, err := normalizeFormula(s, s)
		if err != nil || strings.Contains(got, `\tag`) {
			t.Errorf("%q -> %q %v", s, got, err)
		}
	}
}

func numberedFormula(t *testing.T) []byte {
	img := image.NewRGBA(image.Rect(0, 0, 500, 80))
	draw.Draw(img, img.Bounds(), image.White, image.Point{}, draw.Src)
	for _, box := range []image.Rectangle{image.Rect(0, 0, 500, 1), image.Rect(0, 78, 500, 80), image.Rect(10, 20, 414, 55), image.Rect(460, 20, 490, 55)} {
		draw.Draw(img, box, image.NewUniform(color.Black), image.Point{}, draw.Src)
	}
	var data bytes.Buffer
	if err := png.Encode(&data, img); err != nil {
		t.Fatal(err)
	}
	return data.Bytes()
}

func TestFormulaReadsIsolatedScanNumberOnlyWhenMissing(t *testing.T) {
	crop := numberedFormula(t)
	failed := FromInference(func(_ context.Context, prompt string, _ []byte, _ func()) (string, error) {
		if prompt == formulaTask {
			return "x=1", nil
		}
		return "", context.DeadlineExceeded
	})
	var fields map[string]any
	failed.runtime = &paddleVL{log: func(_ slog.Level, event string, attrs ...any) {
		if event != "paddle_vl.number_failed" {
			t.Fatal(event)
		}
		fields = make(map[string]any)
		for i := 0; i < len(attrs); i += 2 {
			fields[attrs[i].(string)] = attrs[i+1]
		}
	}}
	ctx := WithMetrics(t.Context(), &Metrics{DocumentID: "doc", BlockID: "b", Attempt: 2})
	if got, err := failed.RecognizeFormula(ctx, crop, "", true, nil); err != nil || got != "$$\nx=1\n$$\n" {
		t.Fatal(got, err)
	}
	if fields["documentId"] != "doc" || fields["blockId"] != "b" || fields["attempt"] != 2 || fields["substage"] != "number" {
		t.Fatal(fields)
	}
	for _, source := range []string{"", "x=1 (7.1) R M", "x=1 (7.1)"} {

		labels := 0
		s := FromInference(func(ctx context.Context, prompt string, crop []byte, ready func()) (string, error) {
			ready()
			if prompt == formulaTask {
				return "x=1", nil
			}
			labels++
			cfg, err := png.DecodeConfig(bytes.NewReader(crop))
			if err != nil || prompt != "OCR:" || cfg.Width >= 150 || cfg.Height != 77 {
				t.Fatal(cfg, prompt, err)
			}
			return "(7.1)", nil
		})
		got, err := s.RecognizeFormula(t.Context(), crop, source, true, func() {})
		s.Close()
		if err != nil || got != "$$\nx=1\n\\tag*{(7.1)}\n$$\n" || (strings.HasSuffix(source, "(7.1)") && labels != 0) || (!strings.HasSuffix(source, "(7.1)") && labels != 1) {
			t.Fatal(got, labels, err)
		}
	}
}

func TestEquationSegments(t *testing.T) {
	got, err := normalizeFormula(`$x=\$5\tag{1}$ \[y=2\tag{2}\]$$z=3$$`, "")
	if err != nil || got != "$$\nx=\\$5\n\\tag*{(1)}\n$$\n\n$$\ny=2\n\\tag*{(2)}\n$$\n\n$$\nz=3\n$$\n" {
		t.Fatal(got, err)
	}
	if _, err := normalizeFormula(`\begin{aligned}a&=b\\c&=d\end{aligned}`, ""); err != nil {
		t.Fatal(err)
	}
	for raw, code := range map[string]string{"$$ $$": "empty_formula", "$a": "unbalanced_delimiter", `\begin{aligned}x`: "unbalanced_delimiter", "Here is the full equation x=2": "prose_output"} {
		if _, err := normalizeFormula(raw, ""); ErrorCode(err) != code {
			t.Error(raw, err)
		}
	}
}

func TestSeparatedExerciseTags(t *testing.T) {
	got, err := normalizeFormula(`1. $a=1$\tag{3}  $b=2$\tag{4}`, "")
	if err != nil || !strings.Contains(got, "1. a=1\n\\tag*{(3)}") || !strings.Contains(got, "b=2\n\\tag*{(4)}") {
		t.Fatal(got, err)
	}
}

func TestInternalMathPairs(t *testing.T) {
	for _, raw := range []string{`$$x=1\quad $y=2$$$`, `\[x=\text{cost $p$}\]`} {
		if _, err := normalizeFormula(raw, ""); err != nil {
			t.Fatal(raw, err)
		}
	}
}

func TestTeXScopes(t *testing.T) {
	for _, raw := range []string{`x-y`, `x=\text{if and only if}`, `f (1)`, `x = f (1)`, `x=\text{a \tag{1} b}`} {
		if got, err := normalizeFormula(raw, raw); err != nil || got != "$$\n"+raw+"\n$$\n" {
			t.Errorf("%s => %q %v", raw, got, err)
		}
	}
	for _, raw := range []string{"Answer: 42", "This is an explanation", "$x", `\text{open`, `\[x\)`} {
		if _, err := normalizeFormula(raw, ""); err == nil {
			t.Errorf("accepted %s", raw)
		}
	}
	if got, err := normalizeFormula("$x$ (1) $y$", ""); err != nil || got != "$$\nx\n\\tag*{(1)}\n$$\n\n$$\ny\n$$\n" {
		t.Fatal(got, err)
	}
}

func TestArgumentAndPhraseBoundaries(t *testing.T) {
	for _, raw := range []string{`\frac{ab}{cd}`, `\frac{\sqrt{ab}}{cd}`, `x=\text{if and only if}`, `a-b`, `-42`} {
		if got, err := normalizeFormula(raw, ""); err != nil || got != "$$\n"+raw+"\n$$\n" {
			t.Fatal(raw, got, err)
		}
	}
	for _, raw := range []string{"Answer: -42", "Answer: +42", "Solution： x-y", "The answer is -42"} {
		if _, err := normalizeFormula(raw, ""); ErrorCode(err) != "prose_output" {
			t.Fatal(raw, err)
		}
	}
}

func TestFormulaTextAndFontArguments(t *testing.T) {
	for _, macro := range []string{
		`\text`, `\textrm`, `\textnormal`, `\textbf`, `\textit`, `\textsf`, `\texttt`, `\textup`, `\textsl`, `\textsc`,
		`\mbox`, `\hbox`, `\operatorname`, `\mathrm`, `\mathbf`, `\mathsf`, `\mathtt`, `\mathit`,
	} {
		title := macro + `{Lie~Derivative~of~Function:}`
		body := `\boxed{` + title + `\qquad(\mathscr{L}_{v}f)_{p}=v_{p}[f].}`
		if got, err := normalizeFormula(`\[`+body+`\]`, ""); err != nil || got != "$$\n"+body+"\n$$\n" {
			t.Errorf("%s => %q %v", body, got, err)
		}
		for _, raw := range []string{title, `\boxed{` + title + `}`, macro + `{Here is prose}`, macro + `{标题}`} {
			if _, err := normalizeFormula("$"+raw+"$", ""); ErrorCode(err) != "prose_output" {
				t.Errorf("%s => %v", raw, err)
			}
		}
		if _, err := normalizeFormula(macro+`{x={y}`, ""); ErrorCode(err) != "unbalanced_delimiter" {
			t.Errorf("%s => %v", macro, err)
		}
	}
	for _, raw := range []string{`\mathbf{v}`, `\mathrm{d}`, `\mathsf{xy}`, `\mathtt{A}`, `\mathit{α}`} {
		if got, err := normalizeFormula("$"+raw+"$", ""); err != nil || got != "$$\n"+raw+"\n$$\n" {
			t.Errorf("%s => %q %v", raw, got, err)
		}
	}
}

func TestFormulaShortFactorsRequireMathEvidence(t *testing.T) {
	for _, raw := range []string{`2xy\,dx`, `dx\,dy\,dz`, `du\,dv`, `f(x,y)\,dx\,dy`, `x=xy dx`} {
		if got, err := normalizeFormula(raw, ""); err != nil || got != "$$\n"+raw+"\n$$\n" {
			t.Errorf("%s => %q %v", raw, got, err)
		}
	}
	for _, raw := range []string{
		"Here is x=2", "The formula is below", "for all x=2", "is the full equation x=2",
		`x=dx\,XYZ`, `x=AB\,cd`, "ab汉=2", "dx dy", "hello", `$\text{hello world}$`, `$\text{v}$`,
		`$\mathrm{Hello}$`, `$\mathbf{Hi:}$`, `$\mathrm{a~b}$`,
	} {
		if _, err := normalizeFormula(raw, ""); ErrorCode(err) != "prose_output" {
			t.Errorf("%s => %v", raw, err)
		}
	}
}

func TestFormulaRepairsOnlyAnUnclosedOuterBox(t *testing.T) {
	for _, pair := range [][2]string{{`\[`, `\]`}, {"$$", "$$"}, {`\(`, `\)`}, {"$", "$"}} {
		body := `\boxed{\mathrm{Derivative:}\quad x=\frac{a}{b}+\frac12`
		got, err := normalizeFormula(pair[0]+" "+body+pair[1], "(1)")
		if err != nil || got != "$$\n"+body+"}\n\\tag*{(1)}\n$$\n" {
			t.Errorf("%v => %q %v", pair, got, err)
		}
	}
	for _, raw := range []string{
		`\boxed{x`, `\[\frac{x\]`, `\[\boxed{\frac{x}\]`, `\[\boxed{\frac{x}{y\]`,
		`\[\boxed{x}+\frac{y\]`, `\[\boxed{x} + {y\]`, `\[\boxed{\begin{aligned}x\]`,
		`\[\boxed{{x\]`, `\[\boxed{x\)`, `\[\boxed{x`, `\[y\]\[\boxed{x\]`,
		`\[\boxed{x\]\[y\]`, `\[\boxed{Here is x=2\]`, `\[\boxed{\text{hello}\]`,
		`\[\boxed{\]`, `\[\frac{x}\]`, `\frac`, `\frac1`,
	} {
		if got, err := normalizeFormula(raw, ""); ErrorCode(err) != "unbalanced_delimiter" || got != "" {
			t.Errorf("%s => %q %v", raw, got, err)
		}
	}
}

func TestConsecutiveExercisePrefixes(t *testing.T) {
	got, err := normalizeFormula("(1) $x=1$ (2) $y=2$", "")
	if err != nil || got != "$$\n(1) x=1\n$$\n\n$$\n(2) y=2\n$$\n" {
		t.Fatal(got, err)
	}
}

func TestSpacedExercisePrefixes(t *testing.T) {
	for raw, want := range map[string]string{
		"( 1 ) $x=1$":             "$$\n(1) x=1\n$$\n",
		"(1) $x=1$ ( 2 ) $y=2$":   "$$\n(1) x=1\n$$\n\n$$\n(2) y=2\n$$\n",
		`(1) $x=1$ \tag{2} $y=2$`: "$$\n(1) x=1\n\\tag*{(2)}\n$$\n\n$$\ny=2\n$$\n",
	} {
		if got, err := normalizeFormula(raw, ""); err != nil || got != want {
			t.Errorf("%q => %q, %v", raw, got, err)
		}
	}
}
