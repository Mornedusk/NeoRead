package neoread

import (
	"bytes"
	"html"
	"regexp"
	"sort"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/extension"
	"github.com/yuin/goldmark/parser"
	"github.com/yuin/goldmark/text"
	"github.com/yuin/goldmark/util"
)

func utf16Length(s string) int {
	n := 0
	for _, r := range s {
		n += utf16.RuneLen(r)
	}
	return n
}

func textMarkSlice(text string, start, end int) (string, bool) {
	units := utf16.Encode([]rune(text))
	if start < 0 || end > len(units) || start >= end ||
		(start > 0 && units[start] >= 0xdc00 && units[start] <= 0xdfff) ||
		(end < len(units) && units[end] >= 0xdc00 && units[end] <= 0xdfff) {
		return "", false
	}
	return string(utf16.Decode(units[start:end])), true
}

// Each atom covers a half-open UTF-16 interval and its original Markdown
// bytes. Adjacent visible atoms need not be adjacent in the source.
type targetAtom struct {
	start, end int
	src, stop  int
	safe       bool
}

type targetProjection struct {
	visible string
	atoms   []targetAtom
}

func (p targetProjection) selection(start, end int) ([]targetAtom, bool) {
	if start < 0 || end <= start {
		return nil, false
	}
	i := sort.Search(len(p.atoms), func(i int) bool { return p.atoms[i].end > start })
	j := sort.Search(len(p.atoms), func(i int) bool { return p.atoms[i].end >= end })
	if i > j || j == len(p.atoms) || p.atoms[i].start != start || p.atoms[j].end != end {
		return nil, false
	}
	return p.atoms[i : j+1], true
}

// Let Goldmark handle escapes, code and link destinations. Consume TeX
// before its contents can become Markdown emphasis, links or entities.
type targetMathParser struct{}
type targetFormula struct {
	*ast.String
	start, stop int
}

func (targetMathParser) Trigger() []byte { return []byte{'$', '\\'} }
func (targetMathParser) Parse(_ ast.Node, reader text.Reader, _ parser.Context) ast.Node {
	original, seg := reader.Position()
	last := reader.Source()
	size, delimiter := mathSpan(last[seg.Start:])
	if size <= 0 {
		return nil
	}
	stop := seg.Start + size
	// Do not consume Markdown block boundaries or list indentation.
	for {
		line, pos := reader.PeekLine()
		if len(line) == 0 || pos.Start >= stop {
			reader.SetPosition(original, seg)
			return nil
		}
		if stop <= pos.Stop {
			reader.Advance(stop - pos.Start)
			break
		}
		reader.AdvanceLine()
	}
	width := 1
	if last[seg.Start] == '\\' || len(delimiter) == 2 {
		width = 2
	}
	value := strings.TrimSpace(string(last[seg.Start+width : stop-width]))
	return &targetFormula{ast.NewString([]byte(delimiter + value + delimiter)), seg.Start, stop}
}

var targetParser = goldmark.New(goldmark.WithExtensions(extension.GFM),
	goldmark.WithParserOptions(parser.WithInlineParsers(util.Prioritized(targetMathParser{}, 100)))).Parser()

func projectTarget(target string) targetProjection {
	source := []byte(target)
	var p targetProjection
	var visible strings.Builder
	offset := 0
	add := func(value string, start, end int, safe bool) {
		if value == "" {
			return
		}
		next := offset + utf16Length(value)
		p.atoms = append(p.atoms, targetAtom{offset, next, start, end, safe})
		visible.WriteString(value)
		offset = next
	}
	// Literal code and auto-links have visible characters, but cannot be wrapped.
	literal := func(value string, start int) {
		for i, r := range value {
			add(string(r), start+i, start+i+utf8.RuneLen(r), false)
		}
	}
	unsafe := 0
	_ = ast.Walk(targetParser.Parse(text.NewReader(source)), func(node ast.Node, entering bool) (ast.WalkStatus, error) {
		switch node.Kind() {
		case ast.KindLink, ast.KindCodeSpan:
			if entering {
				unsafe++
			} else {
				unsafe--
			}
		case ast.KindImage:
			return ast.WalkSkipChildren, nil
		}
		if !entering {
			return ast.WalkContinue, nil
		}
		switch n := node.(type) {
		case *targetFormula:
			add(string(n.Value), n.start, n.stop, false)
		case *ast.Text:
			start := n.Segment.Start
			value := string(n.Segment.Value(source))
			if n.IsRaw() {
				literal(strings.ReplaceAll(value, "\n", " "), start)
				break
			}
			for i := 0; i < len(value); {
				if decoded, size := markdownReference(value[i:]); size > 0 {
					add(decoded, start+i, start+i+size, false)
					i += size
					continue
				}
				_, size := utf8.DecodeRuneInString(value[i:])
				add(value[i:i+size], start+i, start+i+size, unsafe == 0)
				i += size
			}
			if n.SoftLineBreak() || n.HardLineBreak() {
				if i := bytes.IndexByte(source[n.Segment.Stop:], '\n'); i >= 0 {
					add("\n", n.Segment.Stop, n.Segment.Stop+i+1, false)
				}
			}
		case *ast.AutoLink:
			label := string(n.Label(source))
			from := 0
			if len(p.atoms) > 0 {
				from = p.atoms[len(p.atoms)-1].stop
			}
			if i := strings.Index(target[from:], label); i >= 0 {
				literal(label, from+i)
			}
		case *ast.CodeBlock, *ast.FencedCodeBlock:
			for i := 0; i < n.Lines().Len(); i++ {
				seg := n.Lines().At(i)
				value := string(seg.Value(source))
				if i == n.Lines().Len()-1 {
					value = strings.TrimSuffix(value, "\n")
				}
				literal(value, seg.Start)
			}
		}
		return ast.WalkContinue, nil
	})
	p.visible = visible.String()
	return p
}

var markdownEntity = regexp.MustCompile(`^&(?:#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});`)

// markdownReference decodes a backslash escape or HTML entity at the start of
// source, returning the rendered text and the source length it occupies.
func markdownReference(source string) (string, int) {
	if len(source) > 1 && source[0] == '\\' && strings.IndexByte("!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~", source[1]) >= 0 {
		return source[1:2], 2
	}
	if entity := markdownEntity.FindString(source); entity != "" {
		if decoded := html.UnescapeString(entity); decoded != entity {
			return decoded, len(entity)
		}
	}
	return "", 0
}
