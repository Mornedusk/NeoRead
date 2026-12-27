package neoread

import (
	"errors"
	"regexp"
	"strconv"
	"strings"

	"golang.org/x/net/html"
	"golang.org/x/net/html/atom"
)

// TableConversion is the composed reader view of a separate image row.
type TableConversion struct {
	// Source identifies the table image the conversion belongs to.
	Source string `json:"source"`
	Status string `json:"status,omitempty"`
	Error  string `json:"error,omitempty"`
	// Markdown is set only for a completed conversion.
	Markdown string `json:"markdown,omitempty"`
}

func isTable(b PDFBlock) bool { return b.Label == "table" && b.Image != "" }

var (
	tableRow       = regexp.MustCompile(`^\|.*\|$`)
	tableDelimiter = regexp.MustCompile(`^\|(?:\s*:?-+:?\s*\|)+$`)
)

// tableCells counts a row's cells by its unescaped pipes, as GFM splits them;
// adjacent pipes are an empty cell.
func tableCells(row string) int {
	pipes := 0
	for i := 0; i < len(row); i++ {
		switch row[i] {
		case '\\':
			i++
		case '|':
			pipes++
		}
	}
	return pipes - 1
}

// tableMarkdown accepts GFM tables, optionally followed by note paragraphs.
// Every table needs a delimiter row matching its header, or it renders as
// text, and every body row the header's width: GFM pads or drops cells of a
// mismatched row, silently shifting values out of their columns.
func tableMarkdown(response string) (string, error) {
	invalid := errors.New("表格转换未返回完整的 Markdown 表格，请重试")
	content := unfenceOCR(response)
	if strings.Contains(content, "```") || strings.Contains(content, "~~~") {
		return "", invalid
	}
	lines := strings.Split(content, "\n")
	tables, width := 0, 0
	for i := range lines {
		line := strings.TrimSpace(lines[i])
		if !tableRow.MatchString(line) {
			continue
		}
		if i > 0 && tableRow.MatchString(strings.TrimSpace(lines[i-1])) {
			if tableCells(line) != width {
				return "", invalid
			}
			continue
		}
		// The first row of each table must be a header over a matching delimiter.
		if i+1 == len(lines) {
			return "", invalid
		}
		width = tableCells(line)
		if !tableDelimiter.MatchString(strings.TrimSpace(lines[i+1])) {
			return "", invalid
		}
		tables++
	}
	if tables == 0 {
		return "", invalid
	}
	return content + "\n", nil
}

func normalizeTable(raw string) (string, error) {
	text := unfenceOCR(raw)
	if otslCell.MatchString(text) {
		return otslToMarkdown(text)
	}
	if strings.Contains(strings.ToLower(text), "<table") {
		return htmlTableToMarkdown(text)
	}
	return tableMarkdown(text)
}

// Expand spans into a rectangular grid. Until the given row index each
// column is occupied by an earlier cell. Only the top-left cell carries text.
func htmlTableToMarkdown(text string) (string, error) {
	doc, err := html.Parse(strings.NewReader(text))
	if err != nil {
		return "", err
	}
	var out strings.Builder
	for table := range doc.Descendants() {
		if table.DataAtom != atom.Table {
			continue
		}
		var rows tableGrid
		var until []int
		for tr := range table.Descendants() {
			if tr.DataAtom != atom.Tr || tr.Parent.Parent != table {
				continue
			}
			var row []string
			for cell := range tr.ChildNodes() {
				if cell.DataAtom != atom.Td && cell.DataAtom != atom.Th {
					continue
				}
				cols, height := 1, 1
				for _, a := range cell.Attr {
					n, _ := strconv.Atoi(a.Val)
					switch a.Key {
					case "colspan":
						cols = max(1, n)
					case "rowspan":
						height = max(1, min(65534, n))
					}
				}
				for len(row) < len(until) && until[len(row)] > len(rows) {
					row = append(row, "")
				}
				if cols > 512-len(row) {
					return "", errors.New("表格列数过多")
				}
				var value strings.Builder
				for child := range cell.Descendants() {
					if child.Type == html.TextNode {
						value.WriteString(child.Data)
					} else if child.DataAtom == atom.Br {
						value.WriteString(" ")
					}
				}
				content := value.String()
				for range cols {
					if len(row) == len(until) {
						until = append(until, 0)
					}
					if until[len(row)] > len(rows) {
						return "", errors.New("表格合并单元格重叠")
					}
					until[len(row)] = len(rows) + height
					row = append(row, content)
					content = ""
				}
			}
			rows = append(rows, row)
			if len(rows)*len(until) > 131072 {
				return "", errors.New("表格单元格过多")
			}
		}
		if len(until) == 0 {
			continue
		}
		rows.writeMarkdown(&out, len(until))
		out.WriteString("\n")
	}
	return tableMarkdown(out.String())
}

// Paddle emits OTSL for table crops. Each span continuation occupies
// exactly one empty cell, just like the expanded HTML grid.
var otslCell = regexp.MustCompile(`<[felux]cel>`)

func otslToMarkdown(text string) (string, error) {
	var rows tableGrid
	invalid := errors.New("表格转换未返回完整的单元格")
	for i, line := range strings.Split(strings.TrimSuffix(text, "<nl>"), "<nl>") {
		line = strings.TrimSpace(line)
		tokens := otslCell.FindAllStringIndex(line, -1)
		if len(tokens) == 0 || tokens[0][0] != 0 || (i > 0 && len(tokens) != len(rows[0])) {
			return "", invalid
		}
		row := make([]string, len(tokens))
		for j, pos := range tokens {
			end := len(line)
			if j+1 < len(tokens) {
				end = tokens[j+1][0]
			}
			value := strings.TrimSpace(line[pos[1]:end])
			if line[pos[0]:pos[1]] != "<fcel>" && value != "" {
				return "", invalid
			}
			row[j] = value
		}
		rows = append(rows, row)
	}
	var out strings.Builder
	rows.writeMarkdown(&out, len(rows[0]))
	return tableMarkdown(out.String())
}

type tableGrid [][]string

func (rows tableGrid) writeMarkdown(out *strings.Builder, width int) {
	for i, row := range rows {
		out.WriteString("|")
		for j := 0; j < width; j++ {
			content := ""
			if j < len(row) {
				content = strings.Join(strings.Fields(row[j]), " ")
			}
			out.WriteString(" " + strings.ReplaceAll(content, "|", "\\|") + " |")
		}
		out.WriteByte('\n')
		if i == 0 {
			out.WriteString("|" + strings.Repeat(" --- |", width) + "\n")
		}
	}
}
