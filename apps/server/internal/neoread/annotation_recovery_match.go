package neoread

import (
	"strings"
	"unicode"
	"unicode/utf8"
)

type quoteMatch struct {
	start, end int // UTF-16 in the visible target
	text       string
}

// Never use an old offset on a different snapshot. Only a verified old
// selection may supply context for disambiguating repeated occurrences.
func (p targetProjection) matchQuote(quote, saved string, start, end int) (quoteMatch, bool) {
	quote = strings.TrimSpace(quote)
	if quote == "" {
		return quoteMatch{}, false
	}
	var left, right string
	if old, ok := textMarkSlice(saved, start, end); ok && strings.TrimSpace(old) == quote {
		// Selection offsets may include spaces which the reader trims from quote.
		start += utf16Length(old[:strings.Index(old, quote)])
		end = start + utf16Length(quote)
		if saved == p.visible {
			_, ok := p.selection(start, end)
			if !ok {
				return quoteMatch{}, false
			}
			return quoteMatch{start, end, quote}, true
		}
		before, _ := textMarkSlice(saved, 0, start)
		after, _ := textMarkSlice(saved, end, utf16Length(saved))
		l, r := []rune(before), []rune(after)
		left, right = string(l[max(0, len(l)-12):]), string(r[:min(len(r), 12)])
	}
	target := p.visible
	var offsets []int
	if !strings.Contains(target, quote) {
		if strings.Contains(quote, "$") {
			return quoteMatch{}, false
		}
		target, offsets = normalizedQuote(target)
		quote, _ = normalizedQuote(quote)
		left, _ = normalizedQuote(left)
		right, _ = normalizedQuote(right)
		if quote == "" {
			return quoteMatch{}, false
		}
	}
	i := strings.Index(target, quote)
	if i < 0 {
		return quoteMatch{}, false
	}
	if i != strings.LastIndex(target, quote) {
		context := left + quote + right
		i = strings.Index(target, context)
		if i < 0 || i != strings.LastIndex(target, context) {
			return quoteMatch{}, false
		}
		i += len(left)
	}
	j := i + len(quote)
	if offsets != nil {
		i = offsets[i]
		last := offsets[j-1]
		_, size := utf8.DecodeRuneInString(p.visible[last:])
		j = last + size
	}
	start = utf16Length(p.visible[:i])
	end = start + utf16Length(p.visible[i:j])
	if _, ok := p.selection(start, end); !ok {
		return quoteMatch{}, false
	}
	return quoteMatch{start, end, p.visible[i:j]}, true
}

// Map every normalized byte back to the original rune's byte position.
// Whitespace inside a hit survives, and full-width folding never changes
// the returned selection, even when adjacent characters use surrogate pairs.
func normalizedQuote(value string) (string, []int) {
	var out strings.Builder
	var offsets []int
	for i, r := range value {
		if unicode.IsSpace(r) {
			continue
		}
		if r >= 0xff01 && r <= 0xff5e {
			r -= 0xfee0
		}
		out.WriteRune(r)
		for len(offsets) < out.Len() {
			offsets = append(offsets, i)
		}
	}
	return out.String(), offsets
}
