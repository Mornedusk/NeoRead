package neoread

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/draw"
	"image/png"
	"regexp"
	"strings"
)

func isFormula(b PDFBlock) bool { return b.Label == "display_formula" || b.Label == "inline_formula" }
func isImageAsset(b PDFBlock) bool {
	switch b.Label {
	case "algorithm", "table", "chart", "image", "display_formula", "inline_formula":
		return true
	}
	return !b.OCR && b.Image != ""
}

// The conversion response is already formula-only Markdown.
var completeFormula = regexp.MustCompile(`(?s)^\$\$[^$]*[^\s$][^$]*\$\$(?:\s*\$\$[^$]*[^\s$][^$]*\$\$)*$`)

// \tag{…} or \tag*{…}, optionally wrapping \text{…}; braces may be escaped.
var formulaTag = regexp.MustCompile(`\\tag(\*?)\s*\{\s*(?:\\text\s*\{((?:\\[{}]|[^{}])*)\}|((?:\\[{}]|[^{}])*))\s*\}`)

// Equation numbers: (7.1) (B5) (A.2) (3-12) (IV) [iii] (2.1b) (1') {4} （5） (∗).
var formulaNumberBody = regexp.MustCompile(`^(?:(?:[A-Za-z]{0,2}\d+[a-z]?|[A-Z]|[IVXLCDM]+|[ivxlcdm]+)(?:[.\-–](?:\d+[a-z]?|[A-Z]|[IVXLCDM]+|[ivxlcdm]+))*|[∗*†‡§★])['′″]*$`)

var formulaNumberBrackets = map[string]string{"(": ")", "[": "]", "{": "}", "（": "）", "【": "】", "〔": "〕"}

func validFormulaNumber(n string) bool {
	r := []rune(n)
	if len(r) < 3 || len(r) > 16 || formulaNumberBrackets[string(r[0])] != string(r[len(r)-1]) {
		return false
	}
	return formulaNumberBody.MatchString(string(r[1 : len(r)-1]))
}

// The formula crop may include its equation number and neighbouring text. Keep
// at most one validated number as a trailing \tag*{…}; drop every other tag.
func formulaMarkdown(response string) (string, error) {
	number := ""
	content := strings.TrimSpace(formulaTag.ReplaceAllStringFunc(response, func(tag string) string {
		g := formulaTag.FindStringSubmatch(tag)
		n := strings.NewReplacer(`\{`, "{", `\}`, "}").Replace(strings.TrimSpace(g[2] + g[3]))
		if g[1] == "" && !validFormulaNumber(n) {
			n = "(" + n + ")"
		}
		if number == "" && validFormulaNumber(n) {
			number = n
		}
		return ""
	}))
	if !completeFormula.MatchString(content) || strings.Contains(content, "```") || strings.Contains(content, "~~~") {
		return "", errors.New("公式转换未返回完整的 $$ LaTeX 数学块，请重试")
	}
	if number != "" {
		escaped := strings.NewReplacer("{", `\{`, "}", `\}`).Replace(number)
		content = strings.TrimRight(strings.TrimSuffix(content, "$$"), " \t\n") + "\n\\tag*{" + escaped + "}\n$$"
	}
	return content + "\n", nil
}

// A separated label may follow the math delimiters, or sit just inside
// them. Never treat a function argument f(1) or a TeX group as a label.
var trailingEquation = regexp.MustCompile(`(?:^|\s+|\\q?quad\s*|\\\]|\\\)|\$\$)([（(【〔\[][^()（）\[\]【】〔〕]{1,14}[）)】〕\]])\s*$`)

func takeEquationNumber(text string) (string, string) {
	loc := trailingEquation.FindStringSubmatchIndex(text)
	if loc == nil {
		return text, ""
	}
	n := strings.Join(strings.Fields(text[loc[2]:loc[3]]), "")
	if !validFormulaNumber(n) {
		return text, ""
	}
	body := strings.TrimSpace(text[:loc[2]])
	for _, space := range []string{`\qquad`, `\quad`} {
		body = strings.TrimSpace(strings.TrimSuffix(body, space))
	}
	if strings.HasSuffix(body, "=") || strings.HasSuffix(body, "+") || strings.HasSuffix(body, "-") {
		return text, ""
	}
	return body, n
}

func normalizeFormula(raw, source string) (string, error) {
	text, number := takeEquationNumber(unfenceOCR(raw))
	for _, pair := range [][2]string{{`\(`, `\)`}, {`\[`, `\]`}, {"$$", "$$"}} {
		if len(text) >= 4 && strings.HasPrefix(text, pair[0]) && strings.HasSuffix(text, pair[1]) {
			text = strings.TrimSpace(text[2 : len(text)-2])
			break
		}
	}
	if body, n := takeEquationNumber(text); n != "" && body != "" {
		text, number = body, n
	}
	if number == "" {
		_, number = takeEquationNumber(source)
	}
	if number != "" {
		text += "\n" + `\tag*{` + number + "}"
	}
	return formulaMarkdown("$$\n" + text + "\n$$")
}

func formulaInk(img image.Image, x, y int) bool {
	r, g, b, a := img.At(x, y).RGBA()
	return a > 0x8000 && (r+g+b)/3 < a*3/4
}

// A crop touching a horizontal rule can mark every column as occupied.
// Remove only full-width edge rules before both recognition and projection.
func trimFormulaRules(img image.Image) image.Image {
	bounds := img.Bounds()
	rule := func(y int) bool {
		for x := bounds.Min.X; x < bounds.Max.X; x++ {
			if !formulaInk(img, x, y) {
				return false
			}
		}
		return true
	}
	for !bounds.Empty() && rule(bounds.Min.Y) {
		bounds.Min.Y++
	}
	for !bounds.Empty() && rule(bounds.Max.Y-1) {
		bounds.Max.Y--
	}
	if bounds.Empty() || bounds == img.Bounds() {
		return img
	}
	out := image.NewRGBA(image.Rect(0, 0, bounds.Dx(), bounds.Dy()))
	draw.Draw(out, out.Bounds(), img, bounds.Min, draw.Src)
	return out
}

// A small white margin keeps the crop edges from looking like delimiters.
func formulaCrop(data []byte) ([]byte, image.Image) {
	cfg, err := png.DecodeConfig(bytes.NewReader(data))
	if err != nil || int64(cfg.Width)*int64(cfg.Height) > 12_000_000 {
		return data, nil
	}
	img, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		return data, nil
	}
	img = trimFormulaRules(img)
	b := img.Bounds()
	padded := image.NewRGBA(b.Inset(-4))
	draw.Draw(padded, padded.Bounds(), image.White, image.Point{}, draw.Src)
	draw.Draw(padded, b, img, b.Min, draw.Over)
	var out bytes.Buffer
	if png.Encode(&out, padded) != nil {
		return data, img
	}
	return out.Bytes(), img
}

// When a scan has no text layer the model may omit an isolated label.
// Only inspect a narrow rightmost group separated by a substantial blank
// gutter; ordinary arguments, subscripts and fractions stay in the formula.
func equationNumberCrop(img image.Image) []byte {
	if img == nil {
		return nil
	}
	bounds := img.Bounds()
	w, h := bounds.Dx(), bounds.Dy()
	if w < 3*h || w < 32 {
		return nil
	}
	ink := func(x int) bool {
		for y := 0; y < h; y++ {
			if formulaInk(img, x, y) {
				return true
			}
		}
		return false
	}
	right, gap := -1, 0
	for x := w - 1; x >= w/2; x-- {
		if ink(x) {
			if right < 0 {
				right = x
			}
			gap = 0
		} else if right >= 0 {
			gap++
			// Equation spacing follows the typeset height, even on very long lines.
			if gap >= min(w/9, max(4, h/2)) {
				if right < w*4/5 || right-x-gap > w/5 {
					return nil
				}
				bounds.Min.X = x + gap/2
				sub, ok := img.(interface {
					SubImage(image.Rectangle) image.Image
				})
				if !ok {
					return nil
				}
				var out bytes.Buffer
				if png.Encode(&out, sub.SubImage(bounds)) == nil {
					return out.Bytes()
				}
				return nil
			}
		}
	}
	return nil
}

func (s *Server) recognizeCrop(ctx context.Context, b PDFBlock, crop []byte, ready func()) (string, error) {
	if b.OCR && !isImageAsset(b) {
		raw, err := s.recognize(ctx, "OCR:", crop, ready)
		text := unfenceOCR(raw)
		if err == nil && text == "" {
			err = errors.New("未返回完整的扫描文字")
		}
		return text, err
	}
	var original image.Image
	prompt := formulaTask
	if isTable(b) {
		prompt = tableTask
	} else {
		crop, original = formulaCrop(crop)
	}
	raw, err := s.recognize(ctx, prompt, crop, ready)
	if err != nil {
		return "", err
	}
	if isTable(b) {
		return normalizeTable(raw)
	}
	text, err := normalizeFormula(raw, b.Text)
	if err != nil || b.Label != "display_formula" || formulaTag.MatchString(text) {
		return text, err
	}
	if label := equationNumberCrop(original); label != nil {
		n, readErr := s.recognize(ctx, "OCR:", label, func() {})
		if readErr != nil {
			return "", readErr
		}
		n = strings.Join(strings.Fields(n), "")
		if validFormulaNumber(n) {
			return normalizeFormula(raw, n)
		}
	}
	return text, nil
}

// A separately detected label remains in the export unless the same
// equation already contains it. Never suppress numbers from another row.
func exportedEquationNumber(number PDFBlock, blocks []PDFBlock, translations map[string]TranslationBlock) bool {
	n := number.Bounds
	label := strings.TrimSpace(number.Text)
	if !validFormulaNumber(label) {
		return false
	}
	for _, b := range blocks {
		if b.Label != "display_formula" {
			continue
		}
		f := b.Bounds
		gap := n.X - f.X - f.Width
		overlap := min(f.Y+f.Height, n.Y+n.Height) - max(f.Y, n.Y)
		if gap < -0.01 || gap > 0.25 || overlap <= 0 || overlap < 0.4*min(f.Height, n.Height) {
			continue
		}
		tr := translations[b.ID]
		if tr.Status == "complete" && strings.Contains(tr.FormulaMarkdown, `\tag*{`+label+"}") {
			return true
		}
	}
	return false
}
