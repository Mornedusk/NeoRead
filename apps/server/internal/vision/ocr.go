package vision

import (
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

var currency = regexp.MustCompile(`^[0-9][0-9,.]*($|[[:space:];:!?)]|[，。])`)
var fenceLine = regexp.MustCompile("^ {0,3}(`{3,}|~{3,})(.*)$")

func parseFence(line string) []string {
	m := fenceLine.FindStringSubmatch(line)
	if m == nil || m[1][0] == '`' && strings.Contains(m[2], "`") {
		return nil
	}
	m[2] = strings.Trim(m[2], " \t")
	return m
}

func closesFence(open string, match []string) bool {
	return match != nil && match[2] == "" && strings.HasPrefix(match[1], open)
}

func unfenceOCR(raw string) string {
	text := strings.Trim(strings.NewReplacer("\r\n", "\n", "\r", "\n").Replace(raw), "\n")
	lines := strings.Split(text, "\n")
	if open := parseFence(lines[0]); open != nil {
		for i, line := range lines[1:] {
			if closesFence(open[1], parseFence(line)) {
				if i == len(lines)-2 {
					text = strings.Join(lines[1:i+1], "\n")
				}
				break
			}
		}
	}
	return strings.TrimSpace(text)
}

func hasOCRFence(text string) bool {
	for line := range strings.SplitSeq(text, "\n") {
		if parseFence(line) != nil {
			return true
		}
	}
	return false
}

// A dollar following whitespace opens a new span in "$5 and $x$".
// Stop at Markdown code or another TeX delimiter.
func inlineDollarEnd(s string) int {
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '\\':
			if i+1 < len(s) && strings.ContainsRune("()[]", rune(s[i+1])) {
				return -1
			}
			i++
		case '`':
			return -1
		case '$':
			prev, _ := utf8.DecodeLastRuneInString(s[:i])
			if i == 0 || unicode.IsSpace(prev) || strings.HasPrefix(s[i:], "$$") {
				return -1
			}
			return i
		}
	}
	return -1
}

// Track Markdown code and TeX independently. Consume escapes in pairs so
// an even run of backslashes leaves the following delimiter active.
func balancedOCR(text string) bool {
	var fence, close string
	var ticks, offset, start int
	for line := range strings.SplitSeq(text, "\n") {
		base := offset
		offset += len(line) + 1
		if fence != "" {
			if closesFence(fence, parseFence(line)) {
				fence = ""
			}
			continue
		}
		if close == "" && ticks == 0 {
			if m := parseFence(line); m != nil {
				fence = m[1]
				continue
			}
		}
		for i := 0; i < len(line); {
			c := line[i]
			if c == '`' && close == "" {
				start := i
				for i < len(line) && line[i] == '`' {
					i++
				}
				if ticks == 0 {
					ticks = i - start
				} else if ticks == i-start {
					ticks = 0
				}
				continue
			}
			if ticks != 0 {
				i++
				continue
			}
			if close != "" && strings.HasPrefix(line[i:], close) {
				i += len(close)
				if _, err := scanTeX(text[start : base+i]); err != nil {
					return false
				}
				close = ""
				continue
			}
			if c == '\\' && i+1 < len(line) {
				switch line[i+1] {
				case '(', '[':
					if close != "" {
						return false
					}
					start = base + i
					close = map[byte]string{'(': "\\)", '[': "\\]"}[line[i+1]]
				case ')', ']':
					return false
				}
				i += 2
				continue
			}
			if c == '$' {
				if close != "" {
					return false
				}
				start = base + i
				if strings.HasPrefix(line[i:], "$$") {
					close = "$$"
					i += 2
					continue
				}
				tail := line[i+1:]
				if end := inlineDollarEnd(tail); end >= 0 {
					if _, err := scanTeX(line[i : i+end+2]); err != nil {
						return false
					}
					i += end + 2
					continue
				}
				next, _ := utf8.DecodeRuneInString(tail)
				if tail != "" && !unicode.IsSpace(next) && !currency.MatchString(tail) {
					return false
				}
			}
			i++
		}
	}
	return close == "" && fence == "" && ticks == 0
}
