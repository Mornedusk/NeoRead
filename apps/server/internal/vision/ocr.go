package vision

import (
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

var currency = regexp.MustCompile(`^[0-9][0-9,.]*($|[[:space:];:!?)]|[，。])`)
var fenceLine = regexp.MustCompile("^ {0,3}(`{3,}|~{3,})[ \t]*([a-zA-Z0-9_+#.-]*)[ \t]*$")

func closesFence(open string, match []string) bool {
	return match != nil && match[2] == "" && strings.HasPrefix(match[1], open)
}

func unfenceOCR(raw string) string {
	text := strings.Trim(strings.NewReplacer("\r\n", "\n", "\r", "\n").Replace(raw), "\n")
	lines := strings.Split(text, "\n")
	if open := fenceLine.FindStringSubmatch(lines[0]); open != nil {
		for i, line := range lines[1:] {
			if closesFence(open[1], fenceLine.FindStringSubmatch(line)) {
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
		if fenceLine.MatchString(line) {
			return true
		}
	}
	return false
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
			if closesFence(fence, fenceLine.FindStringSubmatch(line)) {
				fence = ""
			}
			continue
		}
		if close == "" && ticks == 0 {
			if m := fenceLine.FindStringSubmatch(line); m != nil {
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
				next, _ := utf8.DecodeRuneInString(line[i+1:])
				if i+1 < len(line) && !unicode.IsSpace(next) && !currency.MatchString(line[i+1:]) {
					close = "$"
				}
			}
			i++
		}
	}
	return close == "" && fence == "" && ticks == 0
}
