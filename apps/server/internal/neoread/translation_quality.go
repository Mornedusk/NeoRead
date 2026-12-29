package neoread

import (
	"bytes"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

type protectedPiece struct {
	Token  string `json:"token"`
	Value  string `json:"value"`
	Target string `json:"target,omitempty"`
}

// Positive sizes denote complete formulas, zero denotes literal text and
// negative sizes denote an opening delimiter without a valid closing one.
func mathSpan(s []byte) (int, string) {
	if len(s) == 0 {
		return 0, ""
	}
	width, close, delimiter := 1, "$", "$"
	switch {
	case bytes.HasPrefix(s, []byte("\\(")):
		width, close = 2, "\\)"
	case bytes.HasPrefix(s, []byte("\\[")):
		width, close, delimiter = 2, "\\]", "$$"
	case bytes.HasPrefix(s, []byte("$$")):
		width, close, delimiter = 2, "$$", "$$"
	case s[0] != '$':
		return 0, ""
	}
	currency := width == 1 && len(s) > 1 && s[1] >= '0' && s[1] <= '9'
	for i := width; i < len(s); i++ {
		if bytes.HasPrefix(s[i:], []byte(close)) {
			if currency && i > 0 && s[i-1] == ' ' && i+1 < len(s) && s[i+1] >= '0' && s[i+1] <= '9' {
				return 0, ""
			}
			if len(bytes.TrimSpace(s[width:i])) == 0 {
				return -1, ""
			}
			return i + len(close), delimiter
		}
		if s[i] == '\\' {
			i++
		}
		if i < len(s) && s[i] == '\n' && i+1 < len(s) && s[i+1] == '\n' {
			break
		}
	}
	if currency {
		return 0, ""
	}
	return -1, ""
}

var protectedURL = regexp.MustCompile("^https?://[^\\s<>\\[\\]，。；！？]+")

func literalSpan(data []byte) int {
	if data[0] == 'h' {
		return len(bytes.TrimRight(protectedURL.Find(data), ".,;:!?"))
	}
	if data[0] != '`' {
		return 0
	}
	width := 1
	for width < len(data) && data[width] == data[0] {
		width++
	}
	if i := bytes.Index(data[width:], data[:width]); i >= 0 {
		return 2*width + i
	}
	return 0
}

func prepareBatch(doc Document, m layoutManifest, batch translationBatch, preferences string) translationBatch {
	// Scan all model-visible data, including context and user terminology.
	input := jsonText([]any{doc.Title, doc.Author, m.translationFrontMatter(), batch, preferences})
	prefix := "⟦NR" + id()[:10] + ":"
	for strings.Contains(input, prefix) {
		prefix = "⟦NR" + id()[:10] + ":"
	}
	batch.Paragraphs = slices.Clone(batch.Paragraphs)
	for i, p := range batch.Paragraphs {
		batch.Paragraphs[i] = prepareBlock(p, prefix, i, batch.terms)
	}
	return batch
}

// Both sampling and translation observe the same literal and formula boundaries.
func translationSpans(source string, visit func(string, bool)) {
	data := []byte(source)
	start := 0
	for i := 0; i < len(data); {
		n := literalSpan(data[i:])
		if n == 0 {
			n, _ = mathSpan(data[i:])
		}
		if n <= 0 {
			if data[i] == '\\' && i+1 < len(data) {
				i++
			}
			i++
			continue
		}
		if i > start {
			visit(source[start:i], false)
		}
		visit(source[i:i+n], true)
		i += n
		start = i
	}
	if start < len(data) {
		visit(source[start:], false)
	}
}

func prepareBlock(p translationParagraph, prefix string, index int, terms *glossaryIndex) translationParagraph {
	p.prefix = prefix
	var out, plain strings.Builder
	protect := func(value, target string) {
		token := fmt.Sprintf("%s%d:%d⟧", prefix, index, len(p.Protected))
		p.Protected = append(p.Protected, protectedPiece{token, value, target})
		out.WriteString(token)
		plain.WriteByte(' ')
	}
	if p.Kind == "code" {
		protect(p.Source, "")
	} else {
		translationSpans(p.Source, func(text string, literal bool) {
			if literal {
				protect(text, "")
				return
			}
			pos := 0
			terms.match(text, func(start, end int, term glossaryEntry) {
				if term.Mode == "prefer" {
					p.preferred = append(p.preferred, glossaryTerm{text[start:end], term.Target})
					return
				}
				out.WriteString(text[pos:start])
				plain.WriteString(text[pos:start])
				protect(text[start:end], term.Target)
				pos = end
			})
			out.WriteString(text[pos:])
			plain.WriteString(text[pos:])
		})
	}
	p.Source, p.plain = out.String(), plain.String()
	return p
}

var (
	citationPattern = regexp.MustCompile(`\[\s*\d+(?:\s*[,;-]\s*\d+)*\s*\]`)
	numberPattern   = regexp.MustCompile(`[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?(?:\s*%|\s*(?:kg|mg|mm|cm|km|ms|Hz|GHz|MHz|kHz|mL|GB|MB|kW|m|g|s|K|V|W)\b)?`)
)

func facts(s string) (map[string]int, map[string]int) {
	s = strings.Map(func(r rune) rune {
		if r >= 0xff01 && r <= 0xff5e {
			return r - 0xfee0
		}
		switch r {
		case '−', '–', '—':
			return '-'
		case '、':
			return ','
		}
		return r
	}, s)
	citations, numbers := map[string]int{}, map[string]int{}
	s = citationPattern.ReplaceAllStringFunc(s, func(hit string) string { citations[strings.Join(strings.Fields(hit), "")]++; return " " })
	for _, n := range numberPattern.FindAllString(s, -1) {
		numbers[strings.Join(strings.Fields(n), "")]++
	}
	return citations, numbers
}

func validTargetMath(value string) bool {
	data := []byte(value)
	for i := 0; i < len(data); {
		if n := literalSpan(data[i:]); n > 0 {
			i += n
			continue
		}
		n, delim := mathSpan(data[i:])
		if n < 0 || delim == "$$" {
			return false
		}
		if n == 0 {
			if bytes.HasPrefix(data[i:], []byte("\\)")) || bytes.HasPrefix(data[i:], []byte("\\]")) {
				return false
			}
			if data[i] == '\\' {
				i++
			}
			i++
			continue
		}
		depth := 0
		for j := i; j < i+n; j++ {
			switch data[j] {
			case '\\':
				j++
			case '{':
				depth++
			case '}':
				depth--
				if depth < 0 {
					return false
				}
			case '\t', '\n':
				return false
			}
		}
		if depth != 0 || i+n < len(data) && data[i+n] == '$' {
			return false
		}
		i += n
	}
	return true
}

// Verify occurrence IDs before restoring original bytes. Protected literals
// never participate in numeric checks or a second substitution pass.
func validateTarget(p translationParagraph, target string) (string, translationIssue) {
	bad := func(code, message string) (string, translationIssue) { return "", translationIssue{code, message} }
	if strings.TrimSpace(target) == "" {
		return bad("empty_target", "未返回译文")
	}
	if strings.IndexFunc(target, func(r rune) bool { return r == utf8.RuneError || unicode.IsControl(r) && r != '\n' && r != '\t' }) >= 0 {
		return bad("invalid_output", "译文包含异常控制字符")
	}
	before, after := p.Source, target
	if p.prefix != "" {
		pieces := map[string]string{}
		for _, piece := range p.Protected {
			value := piece.Value
			if piece.Target != "" {
				value = piece.Target
			}
			pieces[piece.Token] = value
		}
		var restored, plain strings.Builder
		for rest := target; ; {
			head, tail, found := strings.Cut(rest, p.prefix)
			restored.WriteString(head)
			plain.WriteString(head)
			if !found {
				break
			}
			suffix, next, closed := strings.Cut(tail, "⟧")
			key := p.prefix + suffix + "⟧"
			value, known := pieces[key]
			if !closed || !known {
				return bad("protected_mismatch", "保护标记重复或不属于此段")
			}
			delete(pieces, key)
			restored.WriteString(value)
			plain.WriteByte(' ')
			rest = next
		}
		if len(pieces) != 0 {
			return bad("protected_mismatch", "缺少保护标记")
		}
		target, after = restored.String(), plain.String()
		before = p.plain
	}
	if strings.Contains(after, "⟦NR") && !strings.Contains(before, "⟦NR") {
		return bad("protected_mismatch", "译文含未知保护标记")
	}
	if strings.TrimSpace(before) != "" && strings.TrimSpace(after) == "" {
		return bad("empty_target", "缺少正文")
	}
	if !validTargetMath(after) {
		return bad("invalid_math", "公式分隔符或括号不匹配")
	}
	for _, syntax := range []string{"![", "<script", "<img", "<tool_call", "http://", "https://"} {
		if strings.Count(after, syntax) > strings.Count(before, syntax) {
			return bad("invalid_output", "译文引入额外标记")
		}
	}
	citations, numbers := facts(before)
	refs, values := facts(after)
	if !maps.Equal(citations, refs) {
		return bad("citation_mismatch", "引文编号或次数不一致")
	}
	if !maps.Equal(numbers, values) {
		return bad("number_mismatch", "数值、单位或次数不一致")
	}
	if p.Kind == "" || p.Kind == "prose" {
		letters := 0
		for _, r := range before {
			if unicode.Is(unicode.Latin, r) {
				letters++
			}
		}
		if letters >= 100 && letters*2 >= utf8.RuneCountInString(before) {
			trimmed := strings.TrimSpace(after)
			if utf8.RuneCountInString(trimmed) < 8 || trimmed == strings.TrimSpace(before) {
				return bad("incomplete_target", "长段落未翻译或严重截断")
			}
			if repeatedPassage(trimmed) && !repeatedPassage(before) {
				return bad("repeated_target", "译文存在异常重复")
			}
		}
	}
	return target, translationIssue{}
}

func repeatedPassage(s string) bool {
	const width = 24
	runes := []rune(s)
	seen := map[string]int{}
	for i := 0; i+width <= len(runes); i++ {
		key := string(runes[i : i+width])
		if seen[key] > 0 && i+1-seen[key] >= width {
			return true
		}
		if seen[key] == 0 {
			seen[key] = i + 1
		}
	}
	return false
}
