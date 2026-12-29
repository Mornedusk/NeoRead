package vision

import (
	"bytes"
	"image"
	"image/draw"
	"image/png"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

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

// Tokens are anchored at the cursor. Commands, escapes and environment
// boundaries are indivisible, including when they occur inside text macros.
var texToken = regexp.MustCompile(`(?s)^(?:\\(?:begin|end)\{[A-Za-z*]+\}|\\[A-Za-z]+\*?|\\.|[\pL]+|[0-9]+|\s+|.)`)
var exercisePrefix = regexp.MustCompile(`^(?:[0-9]{1,4}[.)]|\([0-9]{1,4}\))$`)
var shortIdentifier = regexp.MustCompile(`^[\p{Latin}\p{Greek}0-9]{1,3}$`)
var mathCloser = map[string]string{"$": "$", "$$": "$$", `\[`: `\]`, `\(`: `\)`}
var unbalanced = &Failure{Code: "unbalanced_delimiter", Message: "公式定界符未闭合"}
var prose = &Failure{Code: "prose_output", Message: "识别结果包含非公式文本"}

type texAtom struct {
	raw      string
	depth    int
	command  string // opaque, balanced macro argument
	mathFont bool
}
type texScanner struct{ rest string }

func (s *texScanner) next() string {
	token := texToken.FindString(s.rest)
	s.rest = s.rest[len(token):]
	return token
}

func (s *texScanner) scope(close string, depth int, atoms *[]texAtom) error {
	if depth > 128 {
		return unbalanced
	}
	// A brace group or control sequence is one argument. Bare runs such
	// as the digits in \frac12 supply one argument per character.
	pending := 0
	for s.rest != "" {
		before := s.rest
		t := s.next()
		if t == "$" && close != "$" && strings.HasPrefix(s.rest, "$") {
			t = "$$"
			s.rest = s.rest[1:]
		}
		if t == close {
			close = ""
			break
		}
		if pending > 0 && strings.TrimSpace(t) != "" {
			if strings.HasPrefix(t, `\`) {
				pending--
			} else {
				pending = max(0, pending-utf8.RuneCountInString(t))
			}
		}
		a := texAtom{raw: t, depth: depth}
		end := mathCloser[t]
		switch t {
		case `\frac`, `\dfrac`, `\tfrac`:
			pending += 2
		case "{":
			end = "}"
		case "}", `\]`, `\)`, `\begin`, `\end`, `\`:
			return unbalanced
		case `\mathrm`, `\mathbf`, `\mathsf`, `\mathtt`, `\mathit`:
			a.mathFont = true
			fallthrough
		case `\text`, `\textrm`, `\textnormal`, `\textbf`, `\textit`, `\textsf`, `\texttt`, `\textup`, `\textsl`, `\textsc`,
			`\mbox`, `\hbox`, `\operatorname`, `\tag`, `\tag*`:
			s.rest = strings.TrimLeft(s.rest, " \t\r\n")
			if !strings.HasPrefix(s.rest, "{") {
				return unbalanced
			}
			s.rest = s.rest[1:]
			if err := s.scope("}", depth+1, nil); err != nil {
				return err
			}
			a.raw = before[:len(before)-len(s.rest)]
			a.command = t
		default:
			if strings.HasPrefix(t, `\end{`) {
				return unbalanced
			}
			if strings.HasPrefix(t, `\begin{`) {
				end = `\end` + t[6:]
			}
		}
		if atoms != nil {
			*atoms = append(*atoms, a)
		}
		if end != "" {
			if err := s.scope(end, depth+1, atoms); err != nil {
				return err
			}
			if atoms != nil {
				*atoms = append(*atoms, texAtom{raw: end, depth: depth})
			}
		}
	}
	if pending > 0 || close != "" {
		return unbalanced
	}
	return nil
}

func scanTeX(text string) ([]texAtom, error) {
	var atoms []texAtom
	s := texScanner{text}
	err := s.scope("", 0, &atoms)
	return atoms, err
}

type equation struct {
	body, number    string
	standaloneLabel bool
}

func (a texAtom) argument() string {
	_, arg, _ := strings.Cut(a.raw, "{")
	return strings.TrimSpace(strings.TrimSuffix(arg, "}"))
}

func (a texAtom) tag() string {
	arg := a.argument()
	if strings.HasPrefix(arg, `\text{`) && strings.HasSuffix(arg, "}") {
		arg = strings.TrimSpace(arg[6 : len(arg)-1])
	}
	n := strings.NewReplacer(`\{`, "{", `\}`, "}").Replace(arg)
	if a.command == `\tag` && !ValidFormulaNumber(n) {
		n = "(" + n + ")"
	}
	if ValidFormulaNumber(n) {
		return n
	}
	return ""
}
func (a texAtom) spacing() bool {
	switch a.raw {
	case `\quad`, `\qquad`, `\,`, `\;`, `\:`, `\!`:
		return true
	}
	return strings.TrimSpace(a.raw) == ""
}
func atomText(atoms []texAtom) string {
	var b strings.Builder
	for _, a := range atoms {
		b.WriteString(a.raw)
	}
	return strings.TrimSpace(b.String())
}

// A free-standing label outside math belongs to the preceding segment.
// Inside math whitespace alone is ambiguous (f (1), x = g (2)). Require
// explicit TeX spacing or a completed numeric right-hand side.
func splitLabel(atoms []texAtom) ([]texAtom, string) {
	for i := len(atoms) - 1; i >= 0; i-- {
		a := atoms[i]
		if a.depth != 0 || formulaNumberBrackets[a.raw] == "" || a.raw == "{" {
			continue
		}
		n := strings.Join(strings.Fields(atomText(atoms[i:])), "")
		if !ValidFormulaNumber(n) {
			return atoms, ""
		}
		j := i
		explicit := false
		for j > 0 && atoms[j-1].spacing() {
			j--
			explicit = explicit || atoms[j].raw == `\quad` || atoms[j].raw == `\qquad`
		}
		if j == 0 {
			return nil, n
		}
		if j == i {
			return atoms, ""
		}
		prev := atoms[j-1].raw
		if explicit || ('0' <= prev[0] && prev[0] <= '9' && hasRelation(atoms[:j])) {
			return atoms[:j], n
		}
		return atoms, ""
	}
	return atoms, ""
}
func hasRelation(atoms []texAtom) bool {
	for _, a := range atoms {
		if a.depth == 0 && strings.Contains("=<>≤≥≈≠", a.raw) {
			return true
		}
	}
	return false
}

func shortFactor(t string) bool {
	return len(t) == 2 && 'a' <= t[0] && t[0] <= 'z' && 'a' <= t[1] && t[1] <= 'z'
}

func parseEquation(atoms []texAtom, outside bool) (equation, error) {
	var e equation
	body := atoms[:0]
	for _, a := range atoms {
		if a.depth == 0 && (a.command == `\tag` || a.command == `\tag*`) {
			if e.number == "" {
				e.number = a.tag()
			}
			continue
		}
		body = append(body, a)
	}
	if rest, n := splitLabel(body); n != "" && (outside || len(rest) > 0) {
		body = rest
		if e.number == "" {
			e.number = n
			e.standaloneLabel = len(rest) == 0
		}
	}
	if outside {
		for len(body) > 0 && (body[0].spacing() || strings.Contains(",;，；", body[0].raw)) {
			body = body[1:]
		}
		for len(body) > 0 && body[len(body)-1].spacing() {
			body = body[:len(body)-1]
		}
		e.body = atomText(body)
		if e.body != "" && !exercisePrefix.MatchString(e.body) {
			return e, prose
		}
		return e, nil
	}
	e.body = atomText(body)
	// A word may form a math identifier in an argument or an expression.
	// Adjacent words form a phrase unless both can be short factors.
	// Explicit TeX spacing between such factors is math evidence (dx\,dy).
	var word string
	var texSpace, hasWord, math, content, textMacro bool
	for _, a := range body {
		if a.spacing() {
			texSpace = texSpace || strings.HasPrefix(a.raw, `\`)
			continue
		}
		t := a.raw
		previousWord, spaced := word, texSpace
		word, texSpace = "", false
		if a.command != "" {
			if a.mathFont && shortIdentifier.MatchString(a.argument()) {
				content, math = true, true
			} else {
				textMacro = true
			}
			continue
		}
		if t == `\boxed` || strings.HasPrefix(t, `\begin{`) || strings.HasPrefix(t, `\end{`) || strings.Contains("{}&$", t) {
			continue
		}
		r, size := utf8.DecodeRuneInString(t)
		switch {
		case previousWord != "" && (r == ':' || r == '：'):
			return e, prose
		case unicode.IsLetter(r):
			if strings.ContainsFunc(t, func(ch rune) bool { return unicode.Is(unicode.Han, ch) }) {
				return e, prose
			}
			if size < len(t) {
				word, hasWord = t, true
				if previousWord != "" {
					if !shortFactor(previousWord) || !shortFactor(word) {
						return e, prose
					}
					math = math || spaced
				}
			} else {
				math = true
			}
			content = true
		case unicode.IsDigit(r):
			content = true
		case strings.HasPrefix(t, `\`):
			math = true
			content = true
		case unicode.Is(unicode.Sm, r) || strings.ContainsRune("+-*/^_−", r):
			// A unary sign supplies no evidence that a preceding word is math.
			math = math || content
		}
	}
	if !content {
		if textMacro {
			return e, prose
		}
		return e, &Failure{Code: "empty_formula", Message: "公式内容为空"}
	}
	if hasWord && !math {
		return e, prose
	}
	return e, nil
}

// In a failed scan the partial token stream must still be inside the
// initial box. A later open group cannot justify closing an earlier box.
func closeOuterBox(text string, atoms []texAtom) (string, bool) {
	if len(atoms) == 0 {
		return "", false
	}
	close := mathCloser[atoms[0].raw]
	body, ok := strings.CutSuffix(text, close)
	if close == "" || !ok {
		return "", false
	}
	atoms = atoms[1:]
	for len(atoms) > 0 && strings.TrimSpace(atoms[0].raw) == "" {
		atoms = atoms[1:]
	}
	if len(atoms) < 2 || atoms[0].raw != `\boxed` || atoms[1].raw != "{" {
		return "", false
	}
	for _, a := range atoms[2:] {
		if a.depth <= 1 {
			return "", false
		}
	}
	return body + "}" + close, true
}

func normalizeFormula(raw, source string) (string, error) {
	text := unfenceOCR(raw)
	atoms, err := scanTeX(text)
	repaired := err == unbalanced
	if repaired {
		var ok bool
		if text, ok = closeOuterBox(text, atoms); !ok {
			return "", err
		}
		atoms, err = scanTeX(text)
	}
	if err != nil {
		return "", err
	}
	result, err := formatFormula(text, source, atoms)
	if repaired && err != nil {
		return "", unbalanced
	}
	return result, err
}

func formatFormula(text, source string, atoms []texAtom) (string, error) {
	// Only top-level lines can be Markdown fences. A line of tildes
	// inside a TeX environment is spacing.
	offset := 0
	for _, a := range atoms {
		if a.depth == 0 && (a.raw == "~" || a.raw == "`") {
			line, _, _ := strings.Cut(text[strings.LastIndexByte(text[:offset], '\n')+1:], "\n")
			if parseFence(line) != nil {
				return "", unbalanced
			}
		}
		offset += len(a.raw)
	}
	var parts []equation
	start := 0
	inside := false
	prefix := ""
	previousPrefixed := false
	gap := func(tokens []texAtom, beforeFormula bool) error {
		extra, err := parseEquation(tokens, true)
		if err != nil {
			return err
		}
		// A series of leading exercise labels continues only before another
		// expression. Explicit tags and trailing labels stay with the previous one.
		if beforeFormula && (len(parts) == 0 || previousPrefixed) && extra.standaloneLabel && exercisePrefix.MatchString(extra.number) {
			prefix = extra.number
			return nil
		}
		if extra.number != "" {
			if len(parts) == 0 {
				return prose
			}
			last := &parts[len(parts)-1]
			if last.number == "" {
				last.number = extra.number
			}
		}
		prefix = extra.body
		return nil
	}
	for i, a := range atoms {
		if a.depth != 0 {
			continue
		}
		switch a.raw {
		case "$", "$$", `\]`, `\[`, `\(`, `\)`:
		default:
			continue
		}
		if !inside {
			if err := gap(atoms[start:i], true); err != nil {
				return "", err
			}
		} else {
			segment := atoms[start:i]
			for j := range segment {
				segment[j].depth--
			}
			e, err := parseEquation(segment, false)
			if err != nil {
				return "", err
			}
			previousPrefixed = prefix != ""
			if previousPrefixed {
				e.body = prefix + " " + e.body
				prefix = ""
			}
			parts = append(parts, e)
		}
		inside = !inside
		start = i + 1
	}
	if len(parts) == 0 {
		e, err := parseEquation(atoms, false)
		if err != nil {
			return "", err
		}
		parts = append(parts, e)
	} else if err := gap(atoms[start:], false); err != nil || prefix != "" {
		return "", prose
	}
	if len(parts) == 1 && parts[0].number == "" {
		if src, err := scanTeX(source); err == nil {
			_, parts[0].number = splitLabel(src)
		}
	}
	var out strings.Builder
	for i, e := range parts {
		if i > 0 {
			out.WriteByte('\n')
		}
		out.WriteString("$$\n" + e.body + "\n")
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
	if encoded := formulaPNG(padded); encoded != nil {
		return encoded, img
	}
	return data, nil
}

func formulaPNG(img image.Image) []byte {
	var out bytes.Buffer
	if png.Encode(&out, img) != nil {
		return nil
	}
	return out.Bytes()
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
				return formulaPNG(sub.SubImage(bounds))
			}
		}
	}
	return nil
}
