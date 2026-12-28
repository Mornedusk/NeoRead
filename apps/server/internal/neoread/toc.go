package neoread

import (
	"regexp"
	"strings"
)

type TOCEntry struct {
	Title string `json:"title"`
	Page  string `json:"page"`
}

const horizontal = "[\\t\\p{Zs}]*"

var tocLine = regexp.MustCompile("^(.*?)(?:[.·…]" + horizontal + "){6,}([0-9]+|[A-Za-z]-[0-9]+|(?i:M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})))" + horizontal + "$")

func parseTOCEntry(label, text string) *TOCEntry {
	if label != "content" || strings.ContainsAny(text, "\r\n\u2028\u2029") {
		return nil
	}
	m := tocLine.FindStringSubmatch(text)
	if m == nil || m[2] == "" {
		return nil
	}
	title := strings.TrimSpace(m[1])
	if strings.Trim(title, ".·…") == "" {
		return nil
	}
	return &TOCEntry{Title: title, Page: m[2]}
}
