package vision

import (
	"bytes"
	"context"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"strings"
	"testing"
)

func TestFormulaMarkdownRequiresFormulaOnlyResponse(t *testing.T) {
	for _, valid := range []string{"$$\nx=1\n$$", "$$x=1$$\n\n$$y=2$$"} {
		if _, err := formulaMarkdown(valid); err != nil {
			t.Fatal(err)
		}
	}
	for _, invalid := range []string{"只有解释", "$$ $$", "$$x$$\n$$ $$", "解释：$$x$$", "$$x$$\n解释", "```latex\n$$x$$\n```"} {
		if _, err := formulaMarkdown(invalid); err == nil {
			t.Fatalf("accepted %q", invalid)
		}
	}
}
func TestFormulaMarkdownKeepsOneValidatedEquationNumber(t *testing.T) {
	for response, want := range map[string]string{
		`$$N_x + q_x = 0 \tag*{(7.1)}$$`:  "$$N_x + q_x = 0\n\\tag*{(7.1)}\n$$\n",
		"$$a$$\n\n$$b\n\\tag{B5}\n$$":     "$$a$$\n\n$$b\n\\tag*{(B5)}\n$$\n",
		`$$x \tag*{\text{[iii]}}$$`:       "$$x\n\\tag*{[iii]}\n$$\n",
		`$$x \tag*{\{4\}}$$`:              "$$x\n\\tag*{\\{4\\}}\n$$\n",
		`$$x \tag*{（II.3′）}$$`:            "$$x\n\\tag*{（II.3′）}\n$$\n",
		`$$x \tag*{where}$$`:              "$$x $$\n",
		`$$x \tag*{(3.1]}$$`:              "$$x $$\n",
		`$$x \tag*{(1)} = y \tag*{(2)}$$`: "$$x  = y\n\\tag*{(1)}\n$$\n",
		`$$x = y$$`:                       "$$x = y$$\n",
	} {
		got, err := formulaMarkdown(response)
		if err != nil || got != want {
			t.Errorf("formulaMarkdown(%q) = %q, %v; want %q", response, got, err, want)
		}
	}
	if _, err := formulaMarkdown(`$$\tag*{(1)}$$`); err == nil {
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

func TestFormulaReadsIsolatedScanNumberOnlyWhenMissing(t *testing.T) {
	img := image.NewRGBA(image.Rect(0, 0, 500, 80))
	draw.Draw(img, img.Bounds(), image.White, image.Point{}, draw.Src)
	for _, box := range []image.Rectangle{image.Rect(0, 0, 500, 1), image.Rect(0, 78, 500, 80), image.Rect(10, 20, 414, 55), image.Rect(460, 20, 490, 55)} {
		draw.Draw(img, box, image.NewUniform(color.Black), image.Point{}, draw.Src)
	}
	var data bytes.Buffer
	if err := png.Encode(&data, img); err != nil {
		t.Fatal(err)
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
		got, err := s.RecognizeFormula(t.Context(), data.Bytes(), source, true, func() {})
		s.Close()
		if err != nil || got != "$$\nx=1\n\\tag*{(7.1)}\n$$\n" || (strings.HasSuffix(source, "(7.1)") && labels != 0) || (!strings.HasSuffix(source, "(7.1)") && labels != 1) {
			t.Fatal(got, labels, err)
		}
	}
}
