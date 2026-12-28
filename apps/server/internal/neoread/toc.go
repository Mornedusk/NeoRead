package neoread

import (
	"regexp"
	"strings"
	"unicode"
)

type TOCEntry struct {
	Title string `json:"title"`
	Page  string `json:"page"`
}

const (
	horizontal = "[\\t\\p{Zs}]*"
	leaderDot  = "[.·…]" + horizontal
	romanPage  = "(?i:M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3}))"
)

var (
	tocLine = regexp.MustCompile("^(.*?)((?:" + leaderDot + ")+)([0-9]+|[A-Za-z]-[0-9]+|" + romanPage + ")" + horizontal + "$")
	// A lone period attached to a word belongs to it. Adjacent dots start a leader.
	abbreviation     = regexp.MustCompile("^\\.[\\t\\p{Zs}]")
	sourceLeader     = regexp.MustCompile("^(?:" + leaderDot + "){6,}$")
	translatedLeader = regexp.MustCompile("(?:" + leaderDot + "){2,}$")
)

func parseTOCEntry(label, text string) *TOCEntry {
	if label != "content" || strings.ContainsAny(text, "\r\n\u2028\u2029") {
		return nil
	}
	m := tocLine.FindStringSubmatch(text)
	if m == nil || m[3] == "" {
		return nil
	}
	title, leader := m[1], m[2]
	if title != "" && strings.TrimRightFunc(title, unicode.IsSpace) == title && abbreviation.MatchString(leader) {
		title += "."
		leader = strings.TrimSpace(leader[1:])
	}
	title = strings.TrimSpace(title)
	if title == "" || !sourceLeader.MatchString(leader) {
		return nil
	}
	return &TOCEntry{Title: title, Page: m[3]}
}

func (b PDFBlock) tocEntry() *TOCEntry {
	return parseTOCEntry(b.Label, b.effectiveText())
}

func (b PDFBlock) exportProse() string {
	if entry := b.tocEntry(); entry != nil {
		return entry.Title + " " + entry.Page
	}
	return b.prose()
}
