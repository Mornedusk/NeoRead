package vision

import (
	"bytes"
	"image"
	"image/draw"
	"image/png"
	"regexp"
	"strings"
)

// \tag{…} or \tag*{…}, optionally wrapping \text{…}; braces may be escaped.
var formulaTag = regexp.MustCompile(`\\tag(\*?)\s*\{\s*(?:\\text\s*\{((?:\\[{}]|[^{}])*)\}|((?:\\[{}]|[^{}])*))\s*\}`)

// Equation numbers: (7.1) (B5) (A.2) (3-12) (IV) [iii] (2.1b) (1') {4} （5） (∗).
var formulaNumberBody = regexp.MustCompile(`^(?:(?:[A-Za-z]{0,2}\d+[a-z]?|[A-Z]|[IVXLCDM]+|[ivxlcdm]+)(?:[.\-–](?:\d+[a-z]?|[A-Z]|[IVXLCDM]+|[ivxlcdm]+))*|[∗*†‡§★])['′″]*$`)

var formulaNumberBrackets = map[string]string{"(": ")", "[": "]", "{": "}", "（": "）", "【": "】", "〔": "〕"}

func ValidFormulaNumber(n string) bool {
	r := []rune(n)
	if len(r) < 3 || len(r) > 16 || formulaNumberBrackets[string(r[0])] != string(r[len(r)-1]) {
		return false
	}
	return formulaNumberBody.MatchString(string(r[1 : len(r)-1]))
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
	if !ValidFormulaNumber(n) {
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

var formulaToken = regexp.MustCompile(`\\(?:begin|end)\{[a-zA-Z*]+\}|\\.|[{}$]`)
var formulaProse = regexp.MustCompile(`(?:[A-Za-z]{2,}\s+){2,}[A-Za-z]{2,}|[\p{Han}]{4,}`)
var equationGap = regexp.MustCompile(`^(?:\s|\\q?quad|\\[,;:!]|[,;，；])*$`)
var exercisePrefix = regexp.MustCompile(`^(?:[0-9]{1,4}[.)]|\([0-9]{1,4}\))$`)
var environmentBoundary = regexp.MustCompile(`\\(?:begin|end)\{[a-zA-Z*]+\}`)
var mathEvidence = regexp.MustCompile(`[\\0-9=+*^_<>∫∑√−×÷α-ωΑ-Ω]|^[A-Za-z]$`)

type equation struct{ body, number string }

func (e *equation) extractTags(text string) string {
	return formulaTag.ReplaceAllStringFunc(text, func(tag string) string {
		g := formulaTag.FindStringSubmatch(tag)
		n := strings.NewReplacer(`\{`, "{", `\}`, "}").Replace(strings.TrimSpace(g[2] + g[3]))
		if g[1] == "" && !ValidFormulaNumber(n) {
			n = "(" + n + ")"
		}
		if e.number == "" && ValidFormulaNumber(n) {
			e.number = n
		}
		return ""
	})
}

func parseEquation(text string) (equation, error) {
	var e equation
	e.body = strings.TrimSpace(e.extractTags(text))
	if rest, n := takeEquationNumber(e.body); n != "" && rest != "" {
		e.body = rest
		if e.number == "" {
			e.number = n
		}
	}
	if strings.Trim(strings.TrimSpace(environmentBoundary.ReplaceAllString(e.body, "")), "{} \t\r\n&") == "" {
		return e, &Failure{Code: "empty_formula", Message: "公式内容为空"}
	}
	if formulaProse.MatchString(e.body) || !mathEvidence.MatchString(e.body) {
		return e, &Failure{Code: "prose_output", Message: "识别结果包含非公式文本"}
	}
	return e, nil
}

// Scan escaped characters atomically. A stack keeps TeX groups and environments
// inside the current segment, so only top-level delimiters separate equations.
func normalizeFormula(raw, source string) (string, error) {
	text, number := takeEquationNumber(unfenceOCR(raw))
	invalid := &Failure{Code: "unbalanced_delimiter", Message: "公式定界符未闭合"}
	if strings.Contains(text, "~~~") || strings.Contains(text, "```") {
		return "", invalid
	}
	var parts []equation
	var stack []string
	start, pos := 0, 0
	closeMath := ""
	prefix := ""
	gap := func(end int) error {
		extra := strings.TrimSpace(text[start:end])
		if equationGap.MatchString(extra) {
			return nil
		}
		if end < len(text) && exercisePrefix.MatchString(extra) {
			prefix = extra + " "
			return nil
		}
		if len(parts) > 0 {
			last := &parts[len(parts)-1]
			if rest, n := takeEquationNumber(extra); rest == "" && n != "" {
				if last.number == "" {
					last.number = n
				}
				return nil
			}
			if equationGap.MatchString(last.extractTags(extra)) {
				return nil
			}
		}
		return &Failure{Code: "prose_output", Message: "公式外存在其他文本"}
	}
	appendPart := func(end int) error {
		e, err := parseEquation(text[start:end])
		if err != nil {
			return err
		}
		e.body = prefix + e.body
		prefix = ""
		parts = append(parts, e)
		return nil
	}
	for pos < len(text) {
		loc := formulaToken.FindStringIndex(text[pos:])
		if loc == nil {
			break
		}
		i := pos + loc[0]
		pos += loc[1]
		tok := text[i:pos]
		switch {
		case tok == "{":
			stack = append(stack, "}")
		case strings.HasPrefix(tok, `\begin{`):
			stack = append(stack, `\end`+tok[6:])
		case tok == "}" || strings.HasPrefix(tok, `\end{`):
			if len(stack) == 0 || stack[len(stack)-1] != tok {
				return "", invalid
			}
			stack = stack[:len(stack)-1]
		case tok == "$" || tok == `\[` || tok == `\(` || tok == `\]` || tok == `\)`:
			if len(stack) == 0 && tok == "$" && closeMath != "$" && strings.HasPrefix(text[pos:], "$") {
				tok = "$$"
				pos++
			}
			nestedDollar := tok == "$" && closeMath != "" && closeMath != "$"
			if len(stack) > 0 || nestedDollar {
				if len(stack) > 0 && stack[len(stack)-1] == tok {
					stack = stack[:len(stack)-1]
					continue
				}
				if tok != "$" {
					return "", invalid
				}
				stack = append(stack, tok)
				continue
			}
			if closeMath != "" {
				if tok != closeMath {
					return "", invalid
				}
				if err := appendPart(i); err != nil {
					return "", err
				}
				closeMath = ""
			} else {
				if err := gap(i); err != nil {
					return "", err
				}
				switch tok {
				case `\[`:
					closeMath = `\]`
				case `\(`:
					closeMath = `\)`
				case "$", "$$":
					closeMath = tok
				default:
					return "", invalid
				}
			}
			start = pos
		}
	}
	if closeMath != "" || len(stack) != 0 {
		return "", invalid
	}
	if len(parts) == 0 {
		if err := appendPart(len(text)); err != nil {
			return "", err
		}
	} else if err := gap(len(text)); err != nil {
		return "", err
	}
	if number == "" && len(parts) == 1 {
		_, number = takeEquationNumber(source)
	}
	var out strings.Builder
	for i, e := range parts {
		if i > 0 {
			out.WriteByte('\n')
		}
		out.WriteString("$$\n" + e.body + "\n")
		if i == len(parts)-1 && e.number == "" {
			e.number = number
		}
		if e.number != "" {
			escaped := strings.NewReplacer("{", `\{`, "}", `\}`).Replace(e.number)
			out.WriteString(`\tag*{` + escaped + "}\n")
		}
		out.WriteString("$$\n")
	}
	return out.String(), nil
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
